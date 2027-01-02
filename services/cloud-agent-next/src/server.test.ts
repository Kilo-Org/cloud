import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FixedLengthStreamStub } from '../test/stubs/fixed-length-stream.js';
import jwt from 'jsonwebtoken';
import { TRPCError } from '@trpc/server';
import type { Env } from './types.js';
import {
  USER_AUTH_OBSERVATION_EVENT,
  resetUserAuthObservation,
} from '@kilocode/worker-utils/user-auth-observation';
import type { MintBinding } from '@kilocode/service-token-client';
import * as trace from './trace.js';
import {
  mintControlLogUploadGrant,
  mintSandboxTransferGrant,
} from './sandbox-control/sandbox-transfer-grant.js';
import { mintSandboxLaunchCredential } from './sandbox-control/credential.js';
import {
  CONTROL_LOG_STORE_FAILED,
  WORKSPACE_ARTIFACT_STORE_FAILED,
} from './sandbox-control/storage-failure.js';
import {
  WORKSPACE_ARTIFACT_MAX_FILE_BYTES,
  WORKSPACE_ARTIFACT_TRANSFER_TIMEOUT_MS,
} from './shared/workspace-artifacts.js';
import { previewLabel } from './preview/host.js';
import { PREVIEW_SESSION_MISSING_TEXT } from './preview/container-port-fetch.js';
import {
  createRuntimeProxyGrant,
  issueRuntimeCredentialProxyHandle,
} from './runtime-credential-proxy.js';
import {
  RUNTIME_PROXY_ATTESTATION_HEADER,
  verifyRuntimeProxyAttestation,
} from '@kilocode/worker-utils/runtime-proxy-attestation';

const {
  getRunningTerminalClientMock,
  consumeCloudAgentReportBatchMock,
  removeExpiredCloudAgentReportDataMock,
  runCloudAgentOutcomeCollectionMock,
  runCloudAgentOpenStockCollectionMock,
  requireCurrentSessionAccessMock,
  resolveCurrentSessionsAccessMock,
  reconcilePersonalSessionDeletesMock,
  resumePendingWorktreeDeletionsMock,
  fetchAwsByocConnectionMock,
  getPgDbMock,
  getWorkerDbMock,
  loggerInfoMock,
  loggerWarnMock,
  loggerErrorMock,
  loggerWithFieldsMock,
  loggerWithTagsMock,
} = vi.hoisted(() => ({
  getRunningTerminalClientMock: vi.fn(),
  fetchAwsByocConnectionMock: vi.fn(),
  consumeCloudAgentReportBatchMock: vi.fn().mockResolvedValue(undefined),
  removeExpiredCloudAgentReportDataMock: vi.fn().mockResolvedValue(undefined),
  runCloudAgentOutcomeCollectionMock: vi.fn().mockResolvedValue(undefined),
  runCloudAgentOpenStockCollectionMock: vi.fn().mockResolvedValue(undefined),
  requireCurrentSessionAccessMock: vi.fn(),
  resolveCurrentSessionsAccessMock: vi.fn(),
  reconcilePersonalSessionDeletesMock: vi.fn().mockResolvedValue(undefined),
  resumePendingWorktreeDeletionsMock: vi.fn().mockResolvedValue(undefined),
  getPgDbMock: vi.fn(),
  getWorkerDbMock: vi.fn(),
  loggerInfoMock: vi.fn(),
  loggerWarnMock: vi.fn(),
  loggerErrorMock: vi.fn(),
  loggerWithFieldsMock: vi.fn(),
  loggerWithTagsMock: vi.fn(),
}));

vi.mock('./logger.js', () => {
  const withTags = loggerWithTagsMock;
  const logger = {
    setTags: vi.fn(),
    info: loggerInfoMock,
    warn: loggerWarnMock,
    error: loggerErrorMock,
    withFields: loggerWithFieldsMock,
    withTags,
  };
  loggerWithFieldsMock.mockReturnValue(logger);
  withTags.mockReturnValue(logger);

  return {
    logger,
    withLogTags: async (_tags: unknown, fn: () => Promise<void>) => fn(),
    WithLogTags: () => (_target: unknown, _propertyKey: string, descriptor: PropertyDescriptor) =>
      descriptor,
  };
});

vi.mock('./agent-sandbox/factory.js', () => ({
  createAgentSandbox: vi.fn(() => ({
    getRunningTerminalClient: getRunningTerminalClientMock,
  })),
}));

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {
    constructor(_state: unknown, _env: unknown) {}
  },
}));

vi.mock('./router.js', () => ({
  appRouter: {},
}));

vi.mock('./callbacks/index.js', () => ({
  createCallbackQueueConsumer: vi.fn(),
}));

vi.mock('./telemetry/report-consumer.js', () => ({
  CLOUD_AGENT_REPORT_QUEUE_NAMES: new Set([
    'cloud-agent-next-report-queue',
    'cloud-agent-next-report-queue-dev',
    'cloud-agent-next-report-queue-test',
  ]),
  consumeCloudAgentReportBatch: consumeCloudAgentReportBatchMock,
  removeExpiredCloudAgentReportData: removeExpiredCloudAgentReportDataMock,
}));

vi.mock('./telemetry/outcome-aggregate.js', () => ({
  runCloudAgentOutcomeCollection: runCloudAgentOutcomeCollectionMock,
}));

vi.mock('./telemetry/open-stock.js', () => ({
  runCloudAgentOpenStockCollection: runCloudAgentOpenStockCollectionMock,
}));

vi.mock(import('./byoc/aws-credential-resolver.js'), async importOriginal => ({
  ...(await importOriginal()),
  fetchAwsByocConnection: fetchAwsByocConnectionMock,
}));

vi.mock(import('./middleware/auth.js'), async importOriginal => ({
  ...(await importOriginal()),
  authMiddleware: vi.fn(),
}));

vi.mock('./middleware/balance.js', () => ({
  balanceMiddleware: vi.fn(),
}));

vi.mock('./session-access.js', () => ({
  requireCurrentSessionAccess: requireCurrentSessionAccessMock,
  resolveCurrentSessionsAccess: resolveCurrentSessionsAccessMock,
  projectSessionAccessHttpError: (error: unknown) =>
    new Response(
      error instanceof Error && 'code' in error && error.code === 'FORBIDDEN'
        ? 'Session access denied'
        : 'Session access is temporarily unavailable',
      {
        status: error instanceof Error && 'code' in error && error.code === 'FORBIDDEN' ? 403 : 503,
      }
    ),
}));

vi.mock('./db/pg.js', () => ({
  getPgDb: getPgDbMock,
}));

vi.mock(import('./router/handlers/hosted-workspace-mutations.js'), async importOriginal => ({
  ...(await importOriginal()),
  reconcilePersonalSessionDeletes: reconcilePersonalSessionDeletesMock,
}));

vi.mock('./router/handlers/worktree-deletion.js', () => ({
  resumePendingWorktreeDeletions: resumePendingWorktreeDeletionsMock,
}));

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: (...args: unknown[]) => getWorkerDbMock(...args),
}));

const {
  default: worker,
  REPORT_RETENTION_CRON,
  OUTCOME_AGGREGATE_CRON,
  TRPC_MAX_BODY_BYTES,
} = await import('./server.js');
const { authMiddleware } = await import('./middleware/auth.js');
const { WIDGET_APPROVAL_KEY_BATCH_BUDGET_MS, WIDGET_APPROVAL_KEY_BATCH_CONCURRENCY } =
  await import('./widget-approval-key.js');

const secret = 'test-secret';

type MockEnv = {
  CONTAINER_USAGE_METER?: {
    getBillingPolicy: ReturnType<typeof vi.fn>;
    getBillingMode?: ReturnType<typeof vi.fn>;
  };
  NEXTAUTH_SECRET: string;
  SandboxContainment: unknown;
  SandboxSmallContainment: unknown;
  WS_ALLOWED_ORIGINS?: string;
  HYPERDRIVE: { connectionString: string };
  INTERNAL_API_SECRET?: string;
  USER_KILO_FACADE: {
    idFromName: ReturnType<typeof vi.fn>;
    get: ReturnType<typeof vi.fn>;
  };
  STREAM_TICKET_NONCE_DO: {
    idFromName: ReturnType<typeof vi.fn>;
    get: ReturnType<typeof vi.fn>;
  };
  SANDBOX_CONTROL: {
    getByName: ReturnType<typeof vi.fn>;
  };
  SANDBOX_SESSION: {
    idFromName: ReturnType<typeof vi.fn>;
    get: ReturnType<typeof vi.fn>;
  };
  ENVIRONMENT?: Env['ENVIRONMENT'];
  STS_ENVIRONMENT?: Env['STS_ENVIRONMENT'];
  STS_ISSUER?: Env['STS_ISSUER'];
  UTS_TICKET_REDEEMER?: Env['UTS_TICKET_REDEEMER'];
};

type DiscordTestEnv = MockEnv & {
  STS_BROKER_CALLER_HMAC_KEY: string;
  ENVIRONMENT: string;
  STS: MintBinding;
};

function createEnv(): MockEnv {
  return {
    NEXTAUTH_SECRET: secret,
    SandboxContainment: {},
    SandboxSmallContainment: {},
    HYPERDRIVE: { connectionString: 'postgres://test' },
    INTERNAL_API_SECRET: 'test-internal-secret',
    USER_KILO_FACADE: {
      idFromName: vi.fn(),
      get: vi.fn(),
    },
    STREAM_TICKET_NONCE_DO: {
      idFromName: vi.fn(),
      get: vi.fn(),
    },
    SANDBOX_CONTROL: {
      getByName: vi.fn(),
    },
    SANDBOX_SESSION: {
      idFromName: vi.fn(),
      get: vi.fn(() => ({
        isRuntimeAuthorizationRecoveryInProgress: vi.fn().mockResolvedValue(false),
      })),
    },
  };
}

function fetchWorker(request: Request, env: MockEnv): Promise<Response> | Response {
  return worker.fetch(request, env as unknown as Env, {} as ExecutionContext);
}

describe('server request trace context', () => {
  it('extracts valid trace headers into the ambient context before handling the request', async () => {
    const traceparent = `00-${'4'.repeat(32)}-${'5'.repeat(16)}-01`;
    const tracestate = 'kilo=test';
    const expected = { traceparent, tracestate, traceId: '4'.repeat(32) };
    const seen: Array<{ context: unknown; ambient: unknown }> = [];
    const original = trace.runWithTraceContext;
    const spy = vi.spyOn(trace, 'runWithTraceContext').mockImplementation((context, fn) => {
      let ambient: unknown;
      const result = original(context, () => {
        ambient = trace.currentTraceContext();
        return fn();
      });
      seen.push({ context, ambient });
      return result;
    });
    try {
      const response = await fetchWorker(
        new Request('http://worker.test/health', { headers: { traceparent, tracestate } }),
        createEnv()
      );
      expect(response.status).toBe(200);
    } finally {
      spy.mockRestore();
    }

    expect(seen).toEqual([{ context: expected, ambient: expected }]);
  });
});

function signKiloToken(userId = 'usr_1'): string {
  return jwt.sign(
    {
      version: 3,
      kiloUserId: userId,
      apiTokenPepper: null,
    },
    secret,
    { algorithm: 'HS256' }
  );
}

function signKiloTokenWithAudience(audience: string | string[], userId = 'usr_1'): string {
  return jwt.sign(
    {
      version: 3,
      kiloUserId: userId,
      apiTokenPepper: null,
      aud: audience,
    },
    secret,
    { algorithm: 'HS256' }
  );
}

beforeEach(() => {
  getRunningTerminalClientMock.mockReset();
  consumeCloudAgentReportBatchMock.mockClear();
  removeExpiredCloudAgentReportDataMock.mockClear();
  runCloudAgentOutcomeCollectionMock.mockClear();
  runCloudAgentOpenStockCollectionMock.mockClear();
  resumePendingWorktreeDeletionsMock.mockClear();
  loggerInfoMock.mockClear();
  loggerWarnMock.mockClear();
  loggerErrorMock.mockClear();
  loggerWithFieldsMock.mockClear();
  loggerWithTagsMock.mockClear();
  getPgDbMock.mockReset();
  getWorkerDbMock.mockReset().mockReturnValue({
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => [{ api_token_pepper: null, blocked_reason: null }],
        }),
      }),
    }),
  });
  requireCurrentSessionAccessMock.mockReset().mockResolvedValue({
    kiloSessionId: 'ses_12345678901234567890123456',
    organizationId: null,
  });
  resolveCurrentSessionsAccessMock.mockReset();
});

describe('server /stream', () => {
  it('reports and logs a non-JWT ticket as malformed', async () => {
    const env = createEnv();
    const request = new Request(
      `http://worker.test/stream?cloudAgentSessionId=workspace_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa&ticket=abc`,
      { headers: { Upgrade: 'websocket' } }
    );

    const response = await fetchWorker(request, env);

    expect(response.status).toBe(401);
    await expect(response.text()).resolves.toBe('Ticket malformed');
    expect(loggerWithFieldsMock).toHaveBeenCalledWith({
      cloudAgentSessionId: 'workspace_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      error: 'Ticket malformed',
    });
    expect(loggerWarnMock).toHaveBeenCalledWith('/stream: Ticket validation failed');
  });

  it('returns Ticket expired before Durable Object lookup for expired tickets', async () => {
    const ticket = jwt.sign(
      {
        type: 'stream_ticket',
        userId: 'user-1',
        cloudAgentSessionId: 'workspace_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      },
      secret,
      { algorithm: 'HS256', expiresIn: -1 }
    );
    const env = createEnv();
    const request = new Request(
      `http://worker.test/stream?cloudAgentSessionId=workspace_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa&ticket=${encodeURIComponent(ticket)}`,
      {
        headers: { Upgrade: 'websocket' },
      }
    );

    const response = await fetchWorker(request, env);

    expect(response.status).toBe(401);
    await expect(response.text()).resolves.toBe('Ticket expired');
    expect(env.SANDBOX_SESSION.idFromName).not.toHaveBeenCalled();
    expect(env.SANDBOX_SESSION.get).not.toHaveBeenCalled();
  });

  it('rejects a valid ticket when current session access has been removed', async () => {
    const ticket = jwt.sign(
      {
        type: 'stream_ticket',
        userId: 'user-1',
        kiloSessionId: 'ses_12345678901234567890123456',
        cloudAgentSessionId: 'workspace_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      },
      secret,
      { algorithm: 'HS256', expiresIn: 60, audience: 'cloud-agent-stream' }
    );
    const env = createEnv();
    requireCurrentSessionAccessMock.mockRejectedValue(
      Object.assign(new Error('Session access denied'), { code: 'FORBIDDEN' })
    );
    const request = new Request(
      `http://worker.test/stream?cloudAgentSessionId=workspace_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa&ticket=${encodeURIComponent(ticket)}`,
      { headers: { Upgrade: 'websocket' } }
    );

    const response = await fetchWorker(request, env);

    expect(response.status).toBe(403);
    await expect(response.text()).resolves.toBe('Session access denied');
    expect(env.SANDBOX_SESSION.idFromName).not.toHaveBeenCalled();
    expect(env.SANDBOX_SESSION.get).not.toHaveBeenCalled();
  });

  it('upgrades only the redeemed Discord run and never tries the legacy nonce lane on refusal', async () => {
    const runId = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
    const cloudAgentSessionId = `workspace_${runId}`;
    const target = { runId, kiloSessionId: 'ses_fixture', subject: 'owner', organizationId: null };
    const ticket = `ds1.${'a'.repeat(43)}`;
    const fixture: DiscordTestEnv = {
      ...createEnv(),
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
      ENVIRONMENT: 'development',
      STS: {
        async mintTokens({ tokens }) {
          return {
            status: 'ok',
            tokens: tokens.map(entry => ({
              ...entry,
              status: 'issued',
              token: 'fixture',
              jti: 'fixture-id',
              expiresAt: Math.floor(Date.now() / 1000) + 300,
            })),
          };
        },
      },
    };
    const upgrade = vi.fn(async () => new Response('fixture WebSocket handler'));
    fixture.SANDBOX_SESSION.get.mockReturnValue({
      isDiscordRunStreamLive: async () => true,
      fetch: upgrade,
    });
    requireCurrentSessionAccessMock.mockResolvedValue(target);
    const requested = vi.fn(async (_url: URL, options?: RequestInit) => {
      if (options?.body !== JSON.stringify({ runId, ticket }))
        return new Response(null, { status: 403 });
      return requested.mock.calls.length === 1
        ? Response.json(target)
        : new Response(null, { status: 403 });
    });
    vi.stubGlobal('fetch', requested);
    const connect = () =>
      fetchWorker(
        new Request(
          `http://worker.test/stream?cloudAgentSessionId=${cloudAgentSessionId}&ticket=${ticket}`,
          { headers: { Upgrade: 'websocket' } }
        ),
        fixture
      );
    try {
      expect(await (await connect()).text()).toBe('fixture WebSocket handler');
      expect((await connect()).status).toBe(401);
      expect(upgrade).toHaveBeenCalledTimes(1);
      expect(requireCurrentSessionAccessMock).toHaveBeenCalledWith(
        expect.objectContaining({
          cloudAgentSessionId,
          kiloUserId: target.subject,
          expectedOrganizationId: null,
          expectedKiloSessionId: target.kiloSessionId,
        })
      );
      expect(fixture.STREAM_TICKET_NONCE_DO.get).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('server /stream origin policy', () => {
  const sessionId = 'workspace_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

  function streamRequest(origin?: string): Request {
    const headers: Record<string, string> = { Upgrade: 'websocket' };
    if (origin !== undefined) headers.Origin = origin;
    return new Request(`http://worker.test/stream?cloudAgentSessionId=${sessionId}`, { headers });
  }

  it('refuses an origin outside the allowlist before ticket validation', async () => {
    const env = createEnv();
    env.WS_ALLOWED_ORIGINS = 'https://app.example.com';

    const response = await fetchWorker(streamRequest('https://evil.example.com'), env);

    expect(response.status).toBe(403);
    await expect(response.text()).resolves.toBe('Origin not allowed');
    expect(env.SANDBOX_SESSION.idFromName).not.toHaveBeenCalled();
    expect(loggerWithFieldsMock).toHaveBeenCalledWith({ cloudAgentSessionId: sessionId });
  });

  it.each([
    ['an allowlisted origin', 'https://app.example.com'],
    ['no Origin header', undefined],
    ['the null serialization', 'null'],
    ['a Chrome extension origin', 'chrome-extension://abcdefghijklmnopabcdefghijklmnop'],
    ['a Firefox extension origin', 'moz-extension://6b0a1c2e-7c4d-4f2a-9a53-2f5f83f0b1c9'],
  ])('passes %s through to ticket validation', async (_label, origin) => {
    const env = createEnv();
    env.WS_ALLOWED_ORIGINS = 'https://app.example.com';

    const response = await fetchWorker(streamRequest(origin), env);

    expect(response.status).toBe(401);
    await expect(response.text()).resolves.toBe('Missing ticket');
  });

  it('keeps the permissive default when the allowlist is unset', async () => {
    const env = createEnv();

    const response = await fetchWorker(streamRequest('https://evil.example.com'), env);

    expect(response.status).toBe(401);
    await expect(response.text()).resolves.toBe('Missing ticket');
  });
});

describe('server background reporting', () => {
  it('routes report queue batches to the Cloud Agent report consumer', async () => {
    const env = createEnv();
    const batch = {
      queue: 'cloud-agent-next-report-queue',
      messages: [],
    } as unknown as MessageBatch<unknown>;

    await worker.queue(batch, env as unknown as Env, {} as ExecutionContext);

    expect(consumeCloudAgentReportBatchMock).toHaveBeenCalledWith(batch, env);
  });

  it('routes report test queue batches to the Cloud Agent report consumer', async () => {
    const env = createEnv();
    const batch = {
      queue: 'cloud-agent-next-report-queue-test',
      messages: [],
    } as unknown as MessageBatch<unknown>;

    await worker.queue(batch, env as unknown as Env, {} as ExecutionContext);

    expect(consumeCloudAgentReportBatchMock).toHaveBeenCalledWith(batch, env);
  });

  it('routes isolated development report queue batches to the Cloud Agent report consumer', async () => {
    const env = createEnv();
    const batch = {
      queue: 'cloud-agent-next-report-queue-dev',
      messages: [],
    } as unknown as MessageBatch<unknown>;

    await worker.queue(batch, env as unknown as Env, {} as ExecutionContext);

    expect(consumeCloudAgentReportBatchMock).toHaveBeenCalledWith(batch, env);
  });

  it('runs only reporting retention cleanup on the daily cron', async () => {
    const env = createEnv();

    await worker.scheduled(
      { cron: REPORT_RETENTION_CRON } as ScheduledController,
      env as unknown as Env,
      {} as ExecutionContext
    );

    expect(removeExpiredCloudAgentReportDataMock).toHaveBeenCalledTimes(1);
    expect(removeExpiredCloudAgentReportDataMock).toHaveBeenCalledWith(env);
    expect(runCloudAgentOutcomeCollectionMock).not.toHaveBeenCalled();
    expect(runCloudAgentOpenStockCollectionMock).not.toHaveBeenCalled();
    expect(resumePendingWorktreeDeletionsMock).not.toHaveBeenCalled();
  });

  it('runs the outcome and open-stock collections on the 5-minute cron', async () => {
    const env = createEnv();
    const scheduledTime = Date.parse('2026-02-01T00:10:42.000Z');

    await worker.scheduled(
      { cron: OUTCOME_AGGREGATE_CRON, scheduledTime } as ScheduledController,
      env as unknown as Env,
      {} as ExecutionContext
    );

    expect(runCloudAgentOutcomeCollectionMock).toHaveBeenCalledTimes(1);
    expect(runCloudAgentOutcomeCollectionMock).toHaveBeenCalledWith(
      env,
      expect.any(Date),
      scheduledTime
    );
    expect(runCloudAgentOpenStockCollectionMock).toHaveBeenCalledTimes(1);
    expect(runCloudAgentOpenStockCollectionMock).toHaveBeenCalledWith(env);
    expect(resumePendingWorktreeDeletionsMock).toHaveBeenCalledWith(env);
    expect(removeExpiredCloudAgentReportDataMock).not.toHaveBeenCalled();
  });

  it('runs the collections on the tolerated legacy 3-minute cron', async () => {
    const env = createEnv();
    const scheduledTime = Date.parse('2026-02-01T00:10:42.000Z');

    await worker.scheduled(
      { cron: '*/3 * * * *', scheduledTime } as ScheduledController,
      env as unknown as Env,
      {} as ExecutionContext
    );

    expect(runCloudAgentOutcomeCollectionMock).toHaveBeenCalledTimes(1);
    expect(runCloudAgentOutcomeCollectionMock).toHaveBeenCalledWith(
      env,
      expect.any(Date),
      scheduledTime
    );
    expect(runCloudAgentOpenStockCollectionMock).toHaveBeenCalledTimes(1);
    expect(runCloudAgentOpenStockCollectionMock).toHaveBeenCalledWith(env);
    expect(loggerWarnMock).not.toHaveBeenCalled();
  });

  it('still runs the open-stock collection and preserves the outcome error when outcome collection rejects', async () => {
    const env = createEnv();
    const outcomeError = new Error('outcome collection failed');
    runCloudAgentOutcomeCollectionMock.mockRejectedValueOnce(outcomeError);

    await expect(
      worker.scheduled(
        { cron: OUTCOME_AGGREGATE_CRON } as ScheduledController,
        env as unknown as Env,
        {} as ExecutionContext
      )
    ).rejects.toBe(outcomeError);

    expect(runCloudAgentOpenStockCollectionMock).toHaveBeenCalledTimes(1);
    expect(runCloudAgentOpenStockCollectionMock).toHaveBeenCalledWith(env);
  });

  it('runs neither branch for an unrecognized cron and warns', async () => {
    const env = createEnv();

    await worker.scheduled(
      { cron: '0 0 * * 0' } as ScheduledController,
      env as unknown as Env,
      {} as ExecutionContext
    );

    expect(removeExpiredCloudAgentReportDataMock).not.toHaveBeenCalled();
    expect(runCloudAgentOutcomeCollectionMock).not.toHaveBeenCalled();
    expect(runCloudAgentOpenStockCollectionMock).not.toHaveBeenCalled();
    expect(loggerWarnMock).toHaveBeenCalledWith(
      'Cloud Agent scheduled handler received an unrecognized cron',
      { cron: '0 0 * * 0' }
    );
  });
});

describe('server /terminal', () => {
  it('validates control-plane terminal tickets before selecting the session Durable Object', async () => {
    const sessionId = 'workspace_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const env = createEnv();
    const request = new Request(
      `http://worker.test/terminal?cloudAgentSessionId=${sessionId}&ptyId=pty_123&ticket=unused`,
      { headers: { Upgrade: 'websocket' } }
    );

    const response = await fetchWorker(request, env);

    expect(response.status).toBe(401);
    await expect(response.text()).resolves.toBe('Invalid ticket');
    expect(requireCurrentSessionAccessMock).not.toHaveBeenCalled();
    expect(env.STREAM_TICKET_NONCE_DO.idFromName).not.toHaveBeenCalled();
    expect(env.SANDBOX_SESSION.idFromName).not.toHaveBeenCalled();
  });

  it('forwards authorized control-plane browser upgrades without tickets or browser credentials', async () => {
    const sessionId = 'workspace_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const ticket = 'a'.repeat(43);
    const env = createEnv();
    env.WS_ALLOWED_ORIGINS = 'https://app.example.com';
    env.UTS_TICKET_REDEEMER = {
      redeem: async () => ({
        status: 'redeemed',
        redemption: {
          sub: 'user-1',
          org: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          sid: '22222222-2222-4222-8222-222222222222',
          client_id: 'kilo-web',
          purpose: 'terminal',
          audience: 'cloud-agent-terminal',
          resource: `terminal:${sessionId}:pty_123`,
        },
      }),
    };
    const sessionResponse = new Response('bridged', { status: 200 });
    const sessionFetch = vi.fn().mockResolvedValue(sessionResponse);
    env.SANDBOX_SESSION.idFromName.mockReturnValue('sandbox-session-do-id');
    env.SANDBOX_SESSION.get.mockReturnValue({
      fetch: sessionFetch,
      isRuntimeAuthorizationRecoveryInProgress: vi.fn().mockResolvedValue(false),
    });
    const request = new Request(
      `http://worker.test/terminal?cloudAgentSessionId=${sessionId}&ptyId=pty_123&ticket=${encodeURIComponent(ticket)}&role=wrapper&ownerId=attacker`,
      {
        headers: {
          Upgrade: 'websocket',
          Connection: 'Upgrade',
          'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version': '13',
          'Sec-WebSocket-Protocol': 'private-browser-protocol',
          'Sec-WebSocket-Extensions': 'permessage-deflate',
          Origin: 'https://app.example.com',
          Authorization: 'Bearer browser-secret',
          Cookie: 'session=browser-secret',
          'X-Terminal-Role': 'wrapper',
          'X-Internal-Role': 'wrapper',
          'X-Forwarded-User': 'attacker',
        },
      }
    );

    const response = await fetchWorker(request, env);

    expect(response).toBe(sessionResponse);
    expect(requireCurrentSessionAccessMock).toHaveBeenCalledWith({
      env,
      kiloUserId: 'user-1',
      cloudAgentSessionId: sessionId,
      expectedOrganizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    });
    expect(env.SANDBOX_SESSION.idFromName).toHaveBeenCalledWith(`user-1:${sessionId}`);
    expect(getRunningTerminalClientMock).not.toHaveBeenCalled();
    expect(sessionFetch).toHaveBeenCalledOnce();

    const forwarded = sessionFetch.mock.calls[0]?.[0] as Request;
    const forwardedUrl = new URL(forwarded.url);
    expect(forwarded).not.toBe(request);
    expect(forwardedUrl.pathname).toBe('/terminal/browser');
    expect(forwardedUrl.search).toBe('?ptyId=pty_123');
    expect(forwarded.headers.get('upgrade')).toBe('websocket');
    expect(forwarded.headers.get('connection')).toBe('Upgrade');
    expect(forwarded.headers.get('sec-websocket-key')).toBe('dGhlIHNhbXBsZSBub25jZQ==');
    expect(forwarded.headers.get('sec-websocket-version')).toBe('13');
    expect(forwarded.headers.get('sec-websocket-protocol')).toBeNull();
    expect(forwarded.headers.get('sec-websocket-extensions')).toBeNull();
    expect(forwarded.headers.get('origin')).toBeNull();
    expect(forwarded.headers.get('authorization')).toBeNull();
    expect(forwarded.headers.get('cookie')).toBeNull();
    expect(forwarded.headers.get('x-terminal-role')).toBeNull();
    expect(forwarded.headers.get('x-internal-role')).toBeNull();
    expect(forwarded.headers.get('x-forwarded-user')).toBeNull();
  });

  it.each(['pty.invalid', 'pty/invalid', 'a'.repeat(129)])(
    'rejects invalid browser PTY identifiers before ticket validation: %s',
    async ptyId => {
      const sessionId = 'workspace_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
      const env = createEnv();
      const url = new URL('http://worker.test/terminal');
      url.searchParams.set('cloudAgentSessionId', sessionId);
      url.searchParams.set('ptyId', ptyId);
      url.searchParams.set('ticket', 'unused');

      const response = await fetchWorker(
        new Request(url, { headers: { Upgrade: 'websocket' } }),
        env
      );

      expect(response.status).toBe(400);
      await expect(response.text()).resolves.toBe('Invalid ptyId parameter');
      expect(requireCurrentSessionAccessMock).not.toHaveBeenCalled();
      expect(env.STREAM_TICKET_NONCE_DO.idFromName).not.toHaveBeenCalled();
      expect(env.SANDBOX_SESSION.idFromName).not.toHaveBeenCalled();
    }
  );

  it('rejects disallowed WebSocket origins before looking up the session', async () => {
    const ticket = jwt.sign(
      {
        type: 'stream_ticket',
        purpose: 'terminal',
        userId: 'user-1',
        cloudAgentSessionId: 'workspace_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        ptyId: 'pty_123',
      },
      secret,
      { algorithm: 'HS256', expiresIn: 60 }
    );
    const env = createEnv();
    env.WS_ALLOWED_ORIGINS = 'https://app.example.com';
    const request = new Request(
      `http://worker.test/terminal?cloudAgentSessionId=workspace_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa&ptyId=pty_123&ticket=${encodeURIComponent(ticket)}`,
      {
        headers: {
          Upgrade: 'websocket',
          Origin: 'https://evil.example.com',
        },
      }
    );

    const response = await fetchWorker(request, env);

    expect(response.status).toBe(403);
    await expect(response.text()).resolves.toBe('Origin not allowed');
    expect(env.SANDBOX_SESSION.idFromName).not.toHaveBeenCalled();
  });
  it('keeps extension origins out of the terminal origin policy', async () => {
    const env = createEnv();
    env.WS_ALLOWED_ORIGINS = 'https://app.example.com';

    const response = await fetchWorker(
      new Request(
        'http://worker.test/terminal?cloudAgentSessionId=workspace_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa&ptyId=pty_123&ticket=ticket',
        {
          headers: {
            Upgrade: 'websocket',
            Origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
          },
        }
      ),
      env
    );

    expect(response.status).toBe(403);
    await expect(response.text()).resolves.toBe('Origin not allowed');
  });
  it('rejects agent_ sessions before resolving the control-plane Durable Object', async () => {
    const sessionId = 'agent_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const ticket = 'a'.repeat(43);
    const env = createEnv();

    const response = await fetchWorker(
      new Request(
        `http://worker.test/terminal?cloudAgentSessionId=${sessionId}&ptyId=pty_123&ticket=${encodeURIComponent(ticket)}`,
        { headers: { Upgrade: 'websocket' } }
      ),
      env
    );

    expect(response.status).toBe(404);
    await expect(response.text()).resolves.toBe('Not found');
    expect(env.SANDBOX_SESSION.idFromName).not.toHaveBeenCalled();
    expect(env.STREAM_TICKET_NONCE_DO.get).not.toHaveBeenCalled();
  });
});

describe('server runtime credential proxy', () => {
  async function handle(
    kiloSessionId = 'kilo_proxy',
    sessionId = 'workspace_proxy',
    botRuntime = false
  ): Promise<string> {
    return issueRuntimeCredentialProxyHandle(
      { NEXTAUTH_SECRET: secret } as never,
      createRuntimeProxyGrant({
        plane: 'control',
        authorizationId: '11111111-1111-4111-8111-111111111111',
        sessionId,
        kiloSessionId,
        userId: 'usr_proxy',
        orgId: 'org_proxy',
        mode: 'contained',
        allocationId: 'allocation_proxy',
        providerInstanceId: 'provider_proxy',
        connectionId: 'connection_proxy',
        wrapperInstanceId: 'wrapper_proxy',
        leaseExpiresAt: Date.now() + 60_000,
        state: 'active',
      }),
      undefined,
      undefined,
      botRuntime
    );
  }

  it('forwards isolated inference only to its pinned Gateway route with the sandbox origin fence', async () => {
    const localCredentials = await import('./uts-local-credentials.js');
    const runtimeOrigin = await import('./runtime-credential-proxy-origin.js');
    const { isolatedRepositoryOutbound } =
      await import('./sandbox-containers/isolated-repository-outbound.js');
    const env = {
      ...createEnv(),
      ENVIRONMENT: 'development',
      RUNTIME_HANDLE_ISSUER: 'uts',
      WORKER_URL: 'https://worker.test',
    };
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      aud: 'cloud-agent-next:runtime-credential-proxy',
      grantId: '00000000-0000-4000-8000-000000000001',
      authorizationId: '00000000-0000-4000-8000-000000000002',
      sessionId: 'workspace_isolated',
      kiloSessionId: 'kilo_isolated',
      userId: 'user_isolated',
      nonce: 'a'.repeat(43),
      mode: 'contained',
      allocationId: 'allocation_isolated',
      fence: {
        plane: 'control',
        connectionOrdinal: 0,
        connectionId: 'connection_isolated',
        providerInstanceId: 'provider_isolated',
        wrapperInstanceId: 'wrapper_isolated',
      },
      iat: now - 1,
      exp: now + 120,
    };
    const opaque = `${Buffer.from(JSON.stringify({ typ: 'uts-runtime-handle', alg: 'UTS-opaque' })).toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.fixture`;
    const verification = vi
      .spyOn(localCredentials, 'requestUtsLocalCredential')
      .mockResolvedValue({ status: 'ok', body: claims });
    const containerId = 'isolated-container-fixture';
    const proof = await runtimeOrigin.runtimeProxyOriginProof(env, containerId);
    if (proof === null) throw new Error('Missing origin proof fixture');
    const token = jwt.sign(
      { version: 3, kiloUserId: claims.userId, apiTokenPepper: null, aud: 'kilo-gateway' },
      secret,
      { algorithm: 'HS256' }
    );
    const resolve = vi.fn().mockResolvedValue({
      token,
      organizationId: 'org_isolated',
      runtimeAuthorization: {
        userId: claims.userId,
        authorizationId: claims.authorizationId,
        resourceId: claims.sessionId,
      },
    });
    env.SANDBOX_SESSION.get.mockReturnValue({ resolveRuntimeCredentialProxyGrant: resolve });
    const upstream = vi.fn(async (request: Request) => {
      expect(request.headers.get('Authorization')).toBe(`Bearer ${token}`);
      expect(request.headers.get('x-kilocode-organizationid')).toBe('org_isolated');
      expect(request.headers.get(runtimeOrigin.RUNTIME_PROXY_ORIGIN_HEADER)).toBeNull();
      expect(request.headers.get(RUNTIME_PROXY_ATTESTATION_HEADER)).toBeTruthy();
      expect(await request.json()).toMatchObject({ model: 'anthropic/claude-sonnet-4.6' });
      return new Response('ok');
    });
    vi.stubGlobal('fetch', (forwarded: Request) =>
      new URL(forwarded.url).origin === env.WORKER_URL
        ? fetchWorker(forwarded, env)
        : upstream(forwarded)
    );
    const request = (operation: string, includeProof: boolean, model: string) =>
      new Request(`${env.WORKER_URL}/api/isolated-repository-inference/${operation}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${opaque}`,
          'Content-Type': 'application/json',
          ...(includeProof ? { [runtimeOrigin.RUNTIME_PROXY_ORIGIN_HEADER]: proof } : {}),
        },
        body: JSON.stringify({
          model,
          ...(operation === 'responses'
            ? { input: 'Synthetic prompt' }
            : { messages: [{ role: 'user', content: 'Synthetic prompt' }], max_tokens: 128 }),
        }),
      });
    try {
      const model = 'anthropic/claude-sonnet-4.6';
      expect((await fetchWorker(request('messages', false, model), env)).status).toBe(404);
      expect((await fetchWorker(request('messages', true, 'unsupported/model'), env)).status).toBe(
        404
      );
      expect(resolve).not.toHaveBeenCalled();
      expect(upstream).not.toHaveBeenCalled();
      for (const operation of ['chat/completions', 'messages', 'responses']) {
        const inferred = await isolatedRepositoryOutbound({
          request: new Request(
            `${env.WORKER_URL}/api/openrouter/${operation}`,
            request(operation, false, model)
          ),
          env: env as unknown as Parameters<typeof isolatedRepositoryOutbound>[0]['env'],
          ctx: { waitUntil() {} },
          containerId,
          sandboxId: `sbx-${'a'.repeat(48)}`,
          repository: 'example/source',
        });
        expect(inferred.status, operation).toBe(200);
      }
      expect(resolve).toHaveBeenCalledWith(
        opaque,
        proof,
        'kilo-gateway',
        true,
        undefined,
        undefined,
        claims
      );
      expect(upstream.mock.calls.map(([request]) => request.url)).toEqual([
        'http://localhost:3010/api/v1/isolated/chat/completions',
        'http://localhost:3010/api/v1/isolated/messages',
        'http://localhost:3010/api/v1/isolated/responses',
      ]);
    } finally {
      verification.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('forwards ingress-verified UTS claims on non-inference proxy requests', async () => {
    const localCredentials = await import('./uts-local-credentials.js');
    const env = {
      ...createEnv(),
      ENVIRONMENT: 'development',
      RUNTIME_HANDLE_ISSUER: 'uts',
      WORKER_URL: 'https://worker.test',
    };
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      aud: 'cloud-agent-next:runtime-credential-proxy',
      grantId: '00000000-0000-4000-8000-000000000001',
      authorizationId: '00000000-0000-4000-8000-000000000002',
      sessionId: 'workspace_isolated',
      kiloSessionId: 'kilo_isolated',
      userId: 'user_isolated',
      nonce: 'a'.repeat(43),
      mode: 'contained',
      allocationId: 'allocation_isolated',
      fence: {
        plane: 'control',
        connectionOrdinal: 0,
        connectionId: 'connection_isolated',
        providerInstanceId: 'provider_isolated',
        wrapperInstanceId: 'wrapper_isolated',
      },
      iat: now - 1,
      exp: now + 120,
    };
    const opaque = `${Buffer.from(JSON.stringify({ typ: 'uts-runtime-handle', alg: 'UTS-opaque' })).toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.fixture`;
    const verification = vi
      .spyOn(localCredentials, 'requestUtsLocalCredential')
      .mockResolvedValue({ status: 'ok', body: claims });
    const resolve = vi.fn().mockResolvedValue({
      token: 'https://api.kilo.ai:backing-token',
      organizationId: 'org_isolated',
      runtimeAuthorization: {
        userId: claims.userId,
        authorizationId: claims.authorizationId,
        resourceId: claims.sessionId,
      },
    });
    env.SANDBOX_SESSION.get.mockReturnValue({ resolveRuntimeCredentialProxyGrant: resolve });
    const upstream = vi.fn().mockResolvedValue(new Response('ok'));
    vi.stubGlobal('fetch', upstream);
    try {
      const response = await fetchWorker(
        new Request(
          'https://worker.test/api/runtime-credential-proxy/provider/api/openrouter/models',
          {
            headers: { Authorization: `Bearer ${opaque}` },
          }
        ),
        env
      );
      expect(response.status).toBe(200);
      expect(verification).toHaveBeenCalled();
      expect(resolve).toHaveBeenCalledWith(
        opaque,
        undefined,
        'kilo-gateway',
        false,
        undefined,
        undefined,
        claims
      );
      expect(upstream).toHaveBeenCalledOnce();
    } finally {
      verification.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it.each(['/api/runtime-credential-proxy/provider/models', '/api/organizations'])(
    'pins the selected verifier to the configured origin on %s',
    async path => {
      const env = Object.assign(createEnv(), {
        WORKER_URL: 'https://worker.test',
        RUNTIME_HANDLE_ISSUER: 'uts',
      });
      const header = Buffer.from(
        JSON.stringify({ typ: 'uts-runtime-handle', alg: 'UTS-opaque' })
      ).toString('base64url');
      const headers = { Authorization: `Bearer ${header}.e30.fixture` };
      for (const origin of ['https://alternate.test', 'https://worker.test:8443']) {
        const refused = await fetchWorker(new Request(`${origin}${path}`, { headers }), env);
        expect(refused.status).toBe(401);
      }
      const unavailable = await fetchWorker(
        new Request(`https://worker.test${path}`, { headers }),
        env
      );
      expect(unavailable.status).toBe(503);
      expect(unavailable.headers.get('Retry-After')).toBe('1');
      expect(env.SANDBOX_SESSION.get).not.toHaveBeenCalled();
    }
  );

  it('denies invalid handles before resolving a session or fetching', async () => {
    const env = createEnv();
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    const response = await fetchWorker(
      new Request('https://worker.test/api/runtime-credential-proxy/provider/models', {
        headers: { Authorization: 'Bearer invalid' },
      }),
      env
    );
    expect(response.status).toBe(401);
    expect(env.SANDBOX_SESSION.get).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('denies retired agent session handles before resolving a session', async () => {
    const env = createEnv();
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    try {
      const response = await fetchWorker(
        new Request('https://worker.test/api/runtime-credential-proxy/provider/models', {
          headers: { Authorization: `Bearer ${await handle('kilo_proxy', 'agent_proxy')}` },
        }),
        env
      );
      expect(response.status).toBe(401);
      expect(env.SANDBOX_SESSION.get).not.toHaveBeenCalled();
      expect(upstream).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('denies handles when the deployment runtime handle issuer is invalid', async () => {
    const env = Object.assign(createEnv(), { RUNTIME_HANDLE_ISSUER: 'invalid' });
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    const utsHandle = `${Buffer.from(
      JSON.stringify({ typ: 'uts-runtime-handle', alg: 'UTS-opaque' })
    ).toString('base64url')}.e30.fixture`;
    try {
      for (const candidate of [await handle(), utsHandle]) {
        const response = await fetchWorker(
          new Request('https://worker.test/api/runtime-credential-proxy/provider/models', {
            headers: { Authorization: `Bearer ${candidate}` },
          }),
          env
        );
        expect(response.status).toBe(401);
        expect(env.SANDBOX_SESSION.get).not.toHaveBeenCalled();
        expect(upstream).not.toHaveBeenCalled();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('restores only the bot lease root through the ingest binding without forwarding the bearer', async () => {
    const root = 'ses_12345678901234567890123456';
    const binding = vi
      .fn<(request: Request) => Promise<Response>>()
      .mockResolvedValue(new Response(null, { status: 404 }));
    const env = Object.assign(createEnv(), { SESSION_INGEST: { fetch: binding } });
    const lease = {
      token: 'fixture-runtime-bearer',
      botRuntime: true,
      runtimeAuthorization: {
        userId: 'usr_proxy',
        authorizationId: '11111111-1111-4111-8111-111111111111',
        resourceId: 'workspace_proxy',
      },
    };
    env.SANDBOX_SESSION.get.mockReturnValue({
      resolveRuntimeCredentialProxyGrant: async (
        _handle: string,
        _proof: string,
        destination: string
      ) => (destination === 'ingest-binding' ? lease : null),
    });
    const authorization = `Bearer ${await handle(root, 'workspace_proxy', true)}`;
    const request = (id: string) =>
      new Request(
        `https://worker.test/api/runtime-credential-proxy/ingest/api/session/${id}/export`,
        { headers: { Authorization: authorization, 'X-Kilo-User-Id': 'not-the-owner' } }
      );
    expect((await fetchWorker(request('ses_99999999999999999999999999'), env)).status).toBe(401);
    expect((await fetchWorker(request(root), env)).status).toBe(404);
    const requests = binding.mock.calls.map(([sent]) => ({
      path: new URL(sent.url).pathname,
      headers: Object.fromEntries(sent.headers),
    }));
    expect(requests).toEqual([
      { path: `/internal/session/${root}/export`, headers: { 'x-kilo-user-id': 'usr_proxy' } },
    ]);
  });

  it('routes bot-runtime organization model catalog requests through kilo-gateway destination and attestation', async () => {
    const env = Object.assign(createEnv(), { WORKER_URL: 'https://worker.test' });
    const orgId = '9eaf084e-06c7-4322-b622-9450fbd503be';
    const lease = {
      token: 'https://api.kilo.ai:bot-runtime-lease',
      organizationId: orgId,
      botRuntime: true,
      runtimeAuthorization: {
        userId: 'usr_proxy',
        authorizationId: '11111111-1111-4111-8111-111111111111',
        resourceId: 'workspace_proxy',
      },
    };
    const resolve = vi
      .fn()
      .mockImplementation(async (_handle: string, _proof: string, destination: string) =>
        destination === 'kilo-gateway' ? lease : null
      );
    env.SANDBOX_SESSION.get.mockReturnValue({ resolveRuntimeCredentialProxyGrant: resolve });
    const upstream = vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: [] })));
    vi.stubGlobal('fetch', upstream);
    try {
      const botHandle = await issueRuntimeCredentialProxyHandle(
        env,
        {
          version: 2,
          grantId: '22222222-2222-4222-8222-222222222222',
          authorizationId: '11111111-1111-4111-8111-111111111111',
          sessionId: 'workspace_proxy',
          kiloSessionId: 'kilo_proxy',
          userId: 'usr_proxy',
          nonce: 'a'.repeat(43),
          mode: 'contained',
          plane: 'control',
          allocationId: 'alloc_proxy',
          providerInstanceId: 'prov_proxy',
          wrapperInstanceId: 'wrap_proxy',
          connectionId: 'conn_proxy',
          leaseExpiresAt: Date.now() + 60_000,
          state: 'active',
        },
        Date.now(),
        undefined,
        true
      );
      const response = await fetchWorker(
        new Request(`https://worker.test/api/openrouter/organizations/${orgId}/models`, {
          headers: { Authorization: `Bearer ${botHandle}` },
        }),
        env
      );
      expect(response.status).toBe(200);
      expect(resolve).toHaveBeenCalledWith(botHandle, undefined, 'kilo-gateway');
      const [forwarded] = upstream.mock.calls[0] as [Request];
      expect(new URL(forwarded.url).pathname).toBe(`/api/gateway/organizations/${orgId}/models`);
      await expect(
        verifyRuntimeProxyAttestation({
          value: forwarded.headers.get(RUNTIME_PROXY_ATTESTATION_HEADER),
          secret: env.NEXTAUTH_SECRET,
          audience: 'kilo-gateway',
          userId: 'usr_proxy',
          authorizationId: '11111111-1111-4111-8111-111111111111',
          resourceId: 'workspace_proxy',
          bearer: lease.token,
        })
      ).resolves.toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('routes verified facade requests and leaves non-handles to ordinary routing', async () => {
    const env = Object.assign(createEnv(), { WORKER_URL: 'https://worker.test' });
    const resolve = vi.fn().mockResolvedValue({
      token: 'https://api.kilo.ai:backing-token',
      organizationId: 'org_proxy',
      runtimeAuthorization: {
        userId: 'usr_proxy',
        authorizationId: '11111111-1111-4111-8111-111111111111',
        resourceId: 'workspace_proxy',
      },
    });
    env.SANDBOX_SESSION.get.mockReturnValue({ resolveRuntimeCredentialProxyGrant: resolve });
    const upstream = vi.fn().mockResolvedValue(new Response('ok'));
    vi.stubGlobal('fetch', upstream);
    try {
      const authorization = `Bearer ${await handle()}`;
      const requests = [
        ['GET', '/api/profile', undefined],
        ['GET', '/api/defaults', undefined],
        ['GET', '/api/openrouter/models', undefined],
        ['POST', '/api/openrouter/chat/completions', '{}'],
        ['POST', '/api/gateway/chat/completions', '{}'],
        ['POST', '/api/gateway/v1/chat/completions', '{}'],
        ['POST', '/api/gateway/v1/responses', '{}'],
        ['POST', '/api/session', '{"sessionId":"kilo_proxy"}'],
        ['GET', '/api/session/kilo_proxy/export', undefined],
        ['POST', '/api/session/kilo_proxy/ingest', '{}'],
        ['POST', '/api/session/kilo_proxy/title', '{}'],
        ['POST', '/api/exa/search', '{}'],
      ] as const;
      for (const [method, path, body] of requests) {
        const response = await fetchWorker(
          new Request(`https://worker.test${path}`, {
            method,
            headers: {
              Authorization: authorization,
              ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
            },
            ...(body === undefined ? {} : { body }),
          }),
          env
        );
        expect(response.status).toBe(200);
      }
      expect(
        upstream.mock.calls.map(([request]) => new URL((request as Request).url).pathname)
      ).toEqual([
        '/api/profile',
        '/api/defaults',
        '/api/gateway/models',
        '/api/gateway/chat/completions',
        '/api/gateway/chat/completions',
        '/api/gateway/v1/chat/completions',
        '/api/gateway/v1/responses',
        '/api/session',
        '/api/session/kilo_proxy/export',
        '/api/session/kilo_proxy/ingest',
        '/api/session/kilo_proxy/title',
        '/api/exa/search',
      ]);
      const createRequest = upstream.mock.calls[7]?.[0] as Request;
      expect(await createRequest.text()).toBe('{"sessionId":"kilo_proxy"}');

      const invalid = await fetchWorker(
        new Request('https://worker.test/api/profile', {
          headers: { Authorization: 'Bearer invalid' },
        }),
        env
      );
      const unknown = await fetchWorker(
        new Request('https://worker.test/api/not-allowed', {
          headers: { Authorization: authorization },
        }),
        env
      );
      expect(invalid.status).toBe(404);
      expect(unknown.status).toBe(404);
      expect(upstream).toHaveBeenCalledTimes(requests.length);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('does not let one root handle access a sibling path or body-bound ingest request', async () => {
    const env = Object.assign(createEnv(), { WORKER_URL: 'https://worker.test' });
    const firstHandle = await handle();
    const secondHandle = await issueRuntimeCredentialProxyHandle(
      { NEXTAUTH_SECRET: secret } as never,
      createRuntimeProxyGrant({
        plane: 'control',
        authorizationId: '22222222-2222-4222-8222-222222222222',
        sessionId: 'workspace_sibling',
        kiloSessionId: 'kilo_sibling',
        userId: 'usr_proxy',
        mode: 'contained',
        allocationId: 'allocation_proxy',
        providerInstanceId: 'provider_proxy',
        connectionId: 'connection_proxy',
        wrapperInstanceId: 'wrapper_proxy',
        leaseExpiresAt: Date.now() + 60_000,
        state: 'active',
      }),
      undefined,
      undefined,
      true
    );
    const firstResolve = vi.fn().mockResolvedValue({
      token: 'https://api.kilo.ai:backing-token',
      runtimeAuthorization: {
        userId: 'usr_proxy',
        authorizationId: '11111111-1111-4111-8111-111111111111',
        resourceId: 'workspace_proxy',
      },
    });
    const secondResolve = vi.fn().mockResolvedValue({
      token: 'https://api.kilo.ai:backing-token',
      runtimeAuthorization: {
        userId: 'usr_proxy',
        authorizationId: '22222222-2222-4222-8222-222222222222',
        resourceId: 'workspace_sibling',
      },
    });
    env.SANDBOX_SESSION.idFromName.mockImplementation((name: string) => name);
    env.SANDBOX_SESSION.get.mockImplementation((id: string) =>
      id === 'usr_proxy:workspace_proxy'
        ? { resolveRuntimeCredentialProxyGrant: firstResolve }
        : { resolveRuntimeCredentialProxyGrant: secondResolve }
    );
    const upstream = vi.fn().mockResolvedValue(new Response('ok'));
    vi.stubGlobal('fetch', upstream);
    try {
      for (const [path, body] of [
        ['/api/session/kilo_sibling/export', undefined],
        ['/api/session', '{"sessionId":"kilo_sibling"}'],
      ] as const) {
        const response = await fetchWorker(
          new Request(`https://worker.test${path}`, {
            method: body === undefined ? 'GET' : 'POST',
            headers: {
              Authorization: `Bearer ${firstHandle}`,
              ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
            },
            ...(body === undefined ? {} : { body }),
          }),
          env
        );
        expect(response.status).toBe(404);
      }
      expect(upstream).not.toHaveBeenCalled();

      firstResolve.mockResolvedValue(null);

      const surviving = await fetchWorker(
        new Request('https://worker.test/api/session/kilo_sibling/export', {
          headers: { Authorization: `Bearer ${secondHandle}` },
        }),
        env
      );
      expect(surviving.status).toBe(200);
      expect(secondResolve).toHaveBeenCalledOnce();
      expect(upstream).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('recognizes only paths under a safe configured facade prefix', async () => {
    const env = Object.assign(createEnv(), { WORKER_URL: 'https://worker.test/runtime' });
    env.SANDBOX_SESSION.get.mockReturnValue({
      resolveRuntimeCredentialProxyGrant: vi.fn().mockResolvedValue({
        token: 'https://api.kilo.ai:backing-token',
        runtimeAuthorization: {
          userId: 'usr_proxy',
          authorizationId: '11111111-1111-4111-8111-111111111111',
          resourceId: 'workspace_proxy',
        },
      }),
    });
    const upstream = vi.fn().mockResolvedValue(new Response('ok'));
    vi.stubGlobal('fetch', upstream);
    try {
      const authorization = `Bearer ${await handle()}`;
      expect(
        (
          await fetchWorker(
            new Request('https://worker.test/runtime/api/profile', {
              headers: { Authorization: authorization },
            }),
            env
          )
        ).status
      ).toBe(200);
      expect(
        (
          await fetchWorker(
            new Request('https://worker.test/api/profile', {
              headers: { Authorization: authorization },
            }),
            env
          )
        ).status
      ).toBe(404);
      expect(upstream).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('replaces caller credentials, enforces organization identity, and preserves request shape', async () => {
    const env = createEnv();
    const resolve = vi.fn().mockResolvedValue({
      token: 'https://provider.example.test/api/openrouter:backing-token',
      organizationId: 'org_proxy',
      runtimeAuthorization: {
        userId: 'usr_proxy',
        authorizationId: '11111111-1111-4111-8111-111111111111',
        resourceId: 'workspace_proxy',
      },
    });
    env.SANDBOX_SESSION.get.mockReturnValue({ resolveRuntimeCredentialProxyGrant: resolve });
    const upstream = vi.fn(async (request: Request) => {
      expect(request.method).toBe('POST');
      expect(new URL(request.url).pathname).toBe('/api/openrouter/chat/completions');
      expect(await request.text()).toBe('{"stream":true}');
      expect(request.headers.get('authorization')).toMatch(/^Bearer /);
      expect(request.headers.get('authorization')).not.toBe('Bearer caller-token');
      expect(request.headers.get(RUNTIME_PROXY_ATTESTATION_HEADER)).not.toBe(
        'caller-supplied-proof'
      );
      expect(request.headers.get('cookie')).toBeNull();
      expect(request.headers.get('x-kilocode-organizationid')).toBe('org_proxy');
      await expect(
        verifyRuntimeProxyAttestation({
          value: request.headers.get(RUNTIME_PROXY_ATTESTATION_HEADER),
          secret,
          audience: 'kilo-gateway',
          userId: 'usr_proxy',
          authorizationId: '11111111-1111-4111-8111-111111111111',
          resourceId: 'workspace_proxy',
          bearer: 'https://provider.example.test/api/openrouter:backing-token',
        })
      ).resolves.toBe(true);
      return new Response('stream-body', {
        status: 307,
        headers: { Location: 'https://other.test' },
      });
    });
    vi.stubGlobal('fetch', upstream);
    const response = await fetchWorker(
      new Request(
        'https://worker.test/api/runtime-credential-proxy/provider/api/openrouter/chat/completions?stream=true',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${await handle()}`,
            Cookie: 'session=caller',
            'X-Kilocode-OrganizationId': 'attacker-org',
            [RUNTIME_PROXY_ATTESTATION_HEADER]: 'caller-supplied-proof',
            'Content-Type': 'application/json',
          },
          body: '{"stream":true}',
        }
      ),
      env
    );
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('https://other.test');
    await expect(response.text()).resolves.toBe('stream-body');
    expect(resolve).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });

  it('asks for each destination token and never forwards a token for another service', async () => {
    const env = createEnv();
    const runtimeAuthorization = {
      userId: 'usr_proxy',
      authorizationId: '11111111-1111-4111-8111-111111111111',
      resourceId: 'workspace_proxy',
    };
    const tokenFor = (aud: string) =>
      jwt.sign({ version: 3, kiloUserId: 'usr_proxy', apiTokenPepper: null, aud }, secret, {
        algorithm: 'HS256',
      });
    const resolve = vi.fn(
      async (_handle: string, _originProof: string | undefined, destination: string) => ({
        token: tokenFor(destination),
        organizationId: 'org_proxy',
        runtimeAuthorization,
      })
    );
    env.SANDBOX_SESSION.get.mockReturnValue({ resolveRuntimeCredentialProxyGrant: resolve });
    const upstream = vi.fn(async (_request: Request) => new Response('ok'));
    vi.stubGlobal('fetch', upstream);
    try {
      const authorization = `Bearer ${await handle()}`;
      const requests = [
        ['backend', 'GET', '/api/profile', 'kilo-api'],
        ['provider', 'POST', '/api/openrouter/chat/completions', 'kilo-gateway'],
        ['provider', 'GET', '/api/openrouter/organizations/org_proxy/models', 'kilo-api'],
        ['ingest', 'POST', '/api/session/kilo_proxy/ingest', 'session-ingest'],
        ['exa', 'POST', '/api/exa/search', 'kilo-gateway'],
      ] as const;
      for (const [route, method, path, destination] of requests) {
        const response = await fetchWorker(
          new Request(`https://worker.test/api/runtime-credential-proxy/${route}${path}`, {
            method,
            headers: { Authorization: authorization, 'Content-Type': 'application/json' },
            ...(method === 'POST' ? { body: '{}' } : {}),
          }),
          env
        );
        expect(response.status).toBe(200);
        expect(resolve.mock.lastCall?.[2]).toBe(destination);
        const forwarded = upstream.mock.lastCall?.[0];
        const bearer = forwarded?.headers.get('authorization')?.slice('Bearer '.length) ?? '';
        expect(jwt.decode(bearer)).toMatchObject({ aud: destination });
        await expect(
          verifyRuntimeProxyAttestation({
            value: forwarded?.headers.get(RUNTIME_PROXY_ATTESTATION_HEADER),
            secret,
            audience: destination,
            ...runtimeAuthorization,
            bearer,
          })
        ).resolves.toBe(true);
      }
      expect(upstream).toHaveBeenCalledTimes(requests.length);

      // A token for another service is refused before any upstream request.
      resolve.mockResolvedValueOnce({
        token: tokenFor('kilo-api'),
        organizationId: 'org_proxy',
        runtimeAuthorization,
      });
      const refused = await fetchWorker(
        new Request(
          'https://worker.test/api/runtime-credential-proxy/provider/api/openrouter/chat/completions',
          {
            method: 'POST',
            headers: { Authorization: authorization, 'Content-Type': 'application/json' },
            body: '{}',
          }
        ),
        env
      );
      expect(refused.status).toBe(503);
      expect(upstream).toHaveBeenCalledTimes(requests.length);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('selects the catalog destination from the decoded path and admits no new alias', async () => {
    const env = Object.assign(createEnv(), { WORKER_URL: 'https://worker.test' });
    const runtimeAuthorization = {
      userId: 'usr_proxy',
      authorizationId: '11111111-1111-4111-8111-111111111111',
      resourceId: 'workspace_proxy',
    };
    const resolve = vi.fn(
      async (_handle: string, _originProof: string | undefined, destination: string) => ({
        token: jwt.sign(
          { version: 3, kiloUserId: 'usr_proxy', apiTokenPepper: null, aud: destination },
          secret,
          { algorithm: 'HS256' }
        ),
        organizationId: 'org_proxy',
        runtimeAuthorization,
      })
    );
    env.SANDBOX_SESSION.get.mockReturnValue({ resolveRuntimeCredentialProxyGrant: resolve });
    const upstream = vi.fn(async (_request: Request) => new Response('ok'));
    vi.stubGlobal('fetch', upstream);
    try {
      const authorization = `Bearer ${await handle()}`;
      const catalog = '/api/openrouter/organizations/org_proxy/models';
      const equivalent = [
        `/api/runtime-credential-proxy/provider${catalog}`,
        '/api/runtime-credential-proxy/provider/api/openrouter/organizations/org%5Fproxy/models',
        '/api/runtime-credential-proxy/provider/api/gateway/%61pi/organizations/org_proxy/models',
        catalog,
        '/api/openrouter/organizations/org_proxy/mod%65ls',
      ];
      for (const path of equivalent) {
        const response = await fetchWorker(
          new Request(`https://worker.test${path}`, { headers: { Authorization: authorization } }),
          env
        );
        expect(response.status).toBe(200);
        expect(resolve.mock.lastCall?.[2]).toBe('kilo-api');
        const forwarded = upstream.mock.lastCall?.[0];
        expect(new URL(forwarded?.url ?? 'about:blank').pathname).toMatch(
          /\/organizations\/org_proxy\/models$/
        );
        const bearer = forwarded?.headers.get('authorization')?.slice('Bearer '.length) ?? '';
        expect(jwt.decode(bearer)).toMatchObject({ aud: 'kilo-api' });
        await expect(
          verifyRuntimeProxyAttestation({
            value: forwarded?.headers.get(RUNTIME_PROXY_ATTESTATION_HEADER),
            secret,
            audience: 'kilo-api',
            ...runtimeAuthorization,
            bearer,
          })
        ).resolves.toBe(true);
      }
      const forwardedUrls = upstream.mock.calls.map(([request]) => (request as Request).url);
      expect(new Set(forwardedUrls).size).toBe(1);
      expect(upstream).toHaveBeenCalledTimes(equivalent.length);

      resolve.mockClear();
      upstream.mockClear();
      for (const path of [
        '/api/runtime-credential-proxy/provider/api/openrouter/organizations/org_proxy%2fx/models',
        '/api/runtime-credential-proxy/provider/api/openrouter/organizations/org_proxy%5cx/models',
        '/api/runtime-credential-proxy/provider/api/openrouter/organizations/org%255Fproxy/models',
        '/api/runtime-credential-proxy/provider/api/openrouter/organizations/org_proxy/mod%E0%A4%A',
        '/api/openrouter/organizations/org_proxy%2fx/models',
      ]) {
        const response = await fetchWorker(
          new Request(`https://worker.test${path}`, { headers: { Authorization: authorization } }),
          env
        );
        expect(response.status).toBe(404);
      }
      expect(resolve).not.toHaveBeenCalled();
      expect(upstream).not.toHaveBeenCalled();

      // Session creation keeps its literal-path body admission: only the exact
      // path is forwarded, and an encoded alias is still refused.
      const create = (path: string) =>
        fetchWorker(
          new Request(`https://worker.test/api/runtime-credential-proxy/ingest${path}`, {
            method: 'POST',
            headers: { Authorization: authorization, 'Content-Type': 'application/json' },
            body: '{"sessionId":"kilo_proxy"}',
          }),
          env
        );
      expect((await create('/api/session')).status).toBe(200);
      expect(resolve.mock.lastCall?.[2]).toBe('session-ingest');
      expect(upstream).toHaveBeenCalledOnce();
      for (const alias of ['/api/sessio%6e', '/api/%73ession', '/api/session%2f']) {
        expect((await create(alias)).status).toBe(404);
      }
      expect(upstream).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('removes every adjacent prohibited header before injecting runtime credentials', async () => {
    const env = createEnv();
    env.SANDBOX_SESSION.get.mockReturnValue({
      resolveRuntimeCredentialProxyGrant: vi.fn().mockResolvedValue({
        token: 'https://provider.example.test/api/openrouter:backing-token',
        organizationId: 'org_proxy',
        runtimeAuthorization: {
          userId: 'usr_proxy',
          authorizationId: '11111111-1111-4111-8111-111111111111',
          resourceId: 'workspace_proxy',
        },
      }),
    });
    const prohibited = [
      'forwarded',
      'proxy-connection',
      'proxy-a',
      'proxy-b',
      'x-forwarded-a',
      'x-forwarded-b',
      'x-internal-a',
      'x-internal-b',
      'x-kilo-a',
      'x-kilo-b',
      'x-kilocode-a',
      'x-kilocode-b',
      'x-real-ip',
    ];
    const upstream = vi.fn().mockResolvedValue(new Response('ok'));
    vi.stubGlobal('fetch', upstream);
    try {
      const response = await fetchWorker(
        new Request(
          'https://worker.test/api/runtime-credential-proxy/provider/api/openrouter/models',
          {
            headers: {
              ...Object.fromEntries(prohibited.map(name => [name, 'untrusted'])),
              Authorization: `Bearer ${await handle()}`,
              'X-Kilocode-OrganizationId': 'attacker-org',
              'X-Client-Request-Id': 'request_proxy',
            },
          }
        ),
        env
      );
      expect(response.status).toBe(200);
      expect(upstream).toHaveBeenCalledOnce();
      const forwarded = upstream.mock.calls[0][0] as Request;
      for (const name of prohibited) expect(forwarded.headers.get(name)).toBeNull();
      expect(forwarded.headers.get('authorization')).toBe(
        'Bearer https://provider.example.test/api/openrouter:backing-token'
      );
      expect(forwarded.headers.get('x-kilocode-organizationid')).toBe('org_proxy');
      expect(forwarded.headers.get('x-client-request-id')).toBe('request_proxy');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('forwards gateway attribution headers while still replacing the organization header', async () => {
    const env = createEnv();
    env.SANDBOX_SESSION.get.mockReturnValue({
      resolveRuntimeCredentialProxyGrant: vi.fn().mockResolvedValue({
        token: 'https://provider.example.test/api/openrouter:backing-token',
        organizationId: 'org_proxy',
        runtimeAuthorization: {
          userId: 'usr_proxy',
          authorizationId: '11111111-1111-4111-8111-111111111111',
          resourceId: 'workspace_proxy',
        },
      }),
    });
    const attributionHeaders = {
      'X-Kilocode-Feature': 'code-review',
      'X-KILOCODE-EDITORNAME': 'Kilo Cloud Agent',
      'x-kilocode-mode': 'code',
      'X-KILOCODE-MACHINEID': 'machine_proxy',
      'X-KILOCODE-TASKID': 'task_proxy',
      'X-KILOCODE-PROJECTID': 'project_proxy',
      'X-KiloCode-Version': '7.8.1',
      'x-kilo-session': 'session_proxy',
      'x-kilo-request': 'request_proxy',
    };
    const upstream = vi.fn().mockResolvedValue(new Response('ok'));
    vi.stubGlobal('fetch', upstream);
    try {
      const response = await fetchWorker(
        new Request(
          'https://worker.test/api/runtime-credential-proxy/provider/api/openrouter/chat/completions',
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${await handle()}`,
              ...attributionHeaders,
              'X-Kilocode-OrganizationId': 'attacker-org',
              'Content-Type': 'application/json',
            },
            body: '{}',
          }
        ),
        env
      );
      expect(response.status).toBe(200);
      expect(upstream).toHaveBeenCalledOnce();
      const forwarded = upstream.mock.calls[0][0] as Request;
      for (const [name, value] of Object.entries(attributionHeaders)) {
        expect(forwarded.headers.get(name)).toBe(value);
      }
      expect(forwarded.headers.get('x-kilocode-organizationid')).toBe('org_proxy');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('removes generic caller credential headers before injecting runtime credentials', async () => {
    const env = createEnv();
    env.SANDBOX_SESSION.get.mockReturnValue({
      resolveRuntimeCredentialProxyGrant: vi.fn().mockResolvedValue({
        token: 'https://provider.example.test/api/openrouter:backing-token',
        runtimeAuthorization: {
          userId: 'usr_proxy',
          authorizationId: '11111111-1111-4111-8111-111111111111',
          resourceId: 'workspace_proxy',
        },
      }),
    });
    const callerCredentials = ['x-api-key', 'api-key', 'x-auth-token'];
    const upstream = vi.fn().mockResolvedValue(new Response('ok'));
    vi.stubGlobal('fetch', upstream);
    try {
      const response = await fetchWorker(
        new Request(
          'https://worker.test/api/runtime-credential-proxy/provider/api/openrouter/models',
          {
            headers: {
              ...Object.fromEntries(callerCredentials.map(name => [name, 'caller-credential'])),
              Authorization: `Bearer ${await handle()}`,
            },
          }
        ),
        env
      );
      expect(response.status).toBe(200);
      const forwarded = upstream.mock.calls[0][0] as Request;
      for (const name of callerCredentials) expect(forwarded.headers.get(name)).toBeNull();
      expect(forwarded.headers.get('authorization')).toBe(
        'Bearer https://provider.example.test/api/openrouter:backing-token'
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('removes unsafe upstream response headers while preserving redirects and streaming', async () => {
    const env = createEnv();
    env.SANDBOX_SESSION.get.mockReturnValue({
      resolveRuntimeCredentialProxyGrant: vi.fn().mockResolvedValue({
        token: 'https://provider.example.test/api/openrouter:backing-token',
        runtimeAuthorization: {
          userId: 'usr_proxy',
          authorizationId: '11111111-1111-4111-8111-111111111111',
          resourceId: 'workspace_proxy',
        },
      }),
    });
    const unsafeHeaders = [
      'connection',
      'proxy-connection',
      'keep-alive',
      'proxy-authenticate',
      'proxy-authorization',
      'te',
      'trailer',
      'transfer-encoding',
      'upgrade',
      'set-cookie',
    ];
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('stream-body'));
        controller.close();
      },
    });
    const upstream = vi.fn().mockResolvedValue(
      new Response(stream, {
        status: 307,
        statusText: 'Temporary Redirect',
        headers: {
          ...Object.fromEntries(unsafeHeaders.map(name => [name, 'unsafe'])),
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          location: 'https://other.test/continue',
          [RUNTIME_PROXY_ATTESTATION_HEADER]: 'upstream-proof',
        },
      })
    );
    vi.stubGlobal('fetch', upstream);
    try {
      const response = await fetchWorker(
        new Request(
          'https://worker.test/api/runtime-credential-proxy/provider/api/openrouter/models',
          { headers: { Authorization: `Bearer ${await handle()}` } }
        ),
        env
      );
      expect(response.status).toBe(307);
      expect(response.statusText).toBe('Temporary Redirect');
      expect(response.headers.get('location')).toBe('https://other.test/continue');
      expect(response.headers.get('content-type')).toBe('text/event-stream');
      expect(response.headers.get('cache-control')).toBe('no-cache');
      for (const name of unsafeHeaders) expect(response.headers.get(name)).toBeNull();
      expect(response.headers.get(RUNTIME_PROXY_ATTESTATION_HEADER)).toBeNull();
      await expect(response.text()).resolves.toBe('stream-body');
      expect(upstream.mock.calls[0][1]).toEqual({ redirect: 'manual' });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('forwards packaged CLI inference requests to the production gateway', async () => {
    const env = createEnv();
    const resolve = vi.fn().mockResolvedValue({
      token: jwt.sign({ exp: 4_000_000_000 }, secret),
      runtimeAuthorization: {
        userId: 'usr_proxy',
        authorizationId: '11111111-1111-4111-8111-111111111111',
        resourceId: 'workspace_proxy',
      },
    });
    env.SANDBOX_SESSION.get.mockReturnValue({ resolveRuntimeCredentialProxyGrant: resolve });
    const upstream = vi.fn(async (request: Request) => {
      expect(request.method).toBe('POST');
      expect(request.url).toBe('https://api.kilo.ai/api/gateway/chat/completions?stream=true');
      return new Response('ok');
    });
    vi.stubGlobal('fetch', upstream);

    const response = await fetchWorker(
      new Request(
        'https://worker.test/api/runtime-credential-proxy/provider/api/openrouter/chat/completions?stream=true',
        { method: 'POST', headers: { Authorization: `Bearer ${await handle()}` } }
      ),
      env
    );

    expect(response.status).toBe(200);
    expect(upstream).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });

  it.each(['organizations', 'api/organizations'])(
    'forwards the %s model catalog with a kilo-api attestation',
    async organizationPath => {
      const env = createEnv();
      env.SANDBOX_SESSION.get.mockReturnValue({
        resolveRuntimeCredentialProxyGrant: vi.fn().mockResolvedValue({
          token: 'https://api.kilo.ai:backing-token',
          organizationId: 'org_proxy',
          runtimeAuthorization: {
            userId: 'usr_proxy',
            authorizationId: '11111111-1111-4111-8111-111111111111',
            resourceId: 'workspace_proxy',
          },
        }),
      });
      const upstream = vi.fn(async (request: Request) => {
        expect(request.method).toBe('GET');
        expect(request.url).toBe('https://api.kilo.ai/api/gateway/organizations/org_proxy/models');
        await expect(
          verifyRuntimeProxyAttestation({
            value: request.headers.get(RUNTIME_PROXY_ATTESTATION_HEADER),
            secret,
            audience: 'kilo-api',
            userId: 'usr_proxy',
            authorizationId: '11111111-1111-4111-8111-111111111111',
            resourceId: 'workspace_proxy',
            bearer: 'https://api.kilo.ai:backing-token',
          })
        ).resolves.toBe(true);
        return new Response('{}', { headers: { 'content-type': 'application/json' } });
      });
      vi.stubGlobal('fetch', upstream);
      try {
        const response = await fetchWorker(
          new Request(
            `https://worker.test/api/runtime-credential-proxy/provider/api/openrouter/${organizationPath}/org_proxy/models`,
            { headers: { Authorization: `Bearer ${await handle()}` } }
          ),
          env
        );
        expect(response.status).toBe(200);
        expect(upstream).toHaveBeenCalledOnce();
      } finally {
        vi.unstubAllGlobals();
      }
    }
  );

  it('forwards the organization browser policy for the session organization', async () => {
    const env = createEnv();
    env.SANDBOX_SESSION.get.mockReturnValue({
      resolveRuntimeCredentialProxyGrant: vi.fn().mockResolvedValue({
        token: 'https://api.kilo.ai:backing-token',
        organizationId: 'org_proxy',
        runtimeAuthorization: {
          userId: 'usr_proxy',
          authorizationId: '11111111-1111-4111-8111-111111111111',
          resourceId: 'workspace_proxy',
        },
      }),
    });
    const policy = { browserControl: 'allow', browserAllowedOrigins: [] };
    const upstream = vi.fn(async (request: Request) => {
      expect(request.method).toBe('GET');
      expect(request.url).toBe('https://api.kilo.ai/api/organizations/org_proxy/browser-policy');
      await expect(
        verifyRuntimeProxyAttestation({
          value: request.headers.get(RUNTIME_PROXY_ATTESTATION_HEADER),
          secret,
          audience: 'kilo-api',
          userId: 'usr_proxy',
          authorizationId: '11111111-1111-4111-8111-111111111111',
          resourceId: 'workspace_proxy',
          bearer: 'https://api.kilo.ai:backing-token',
        })
      ).resolves.toBe(true);
      return Response.json(policy);
    });
    vi.stubGlobal('fetch', upstream);
    try {
      const response = await fetchWorker(
        new Request(
          'https://worker.test/api/runtime-credential-proxy/backend/api/organizations/org_proxy/browser-policy',
          { headers: { Authorization: `Bearer ${await handle()}` } }
        ),
        env
      );
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual(policy);
      expect(upstream).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('forwards allowlisted Exa requests with a kilo-gateway attestation', async () => {
    const env = createEnv();
    const backingToken = jwt.sign({ exp: 4_000_000_000 }, secret);
    env.SANDBOX_SESSION.get.mockReturnValue({
      resolveRuntimeCredentialProxyGrant: vi.fn().mockResolvedValue({
        token: backingToken,
        organizationId: 'org_proxy',
        runtimeAuthorization: {
          userId: 'usr_proxy',
          authorizationId: '11111111-1111-4111-8111-111111111111',
          resourceId: 'workspace_proxy',
        },
      }),
    });
    const upstream = vi.fn(async (request: Request) => {
      expect(request.method).toBe('POST');
      expect(request.url).toBe('https://api.kilo.ai/api/exa/search');
      expect(request.headers.get('authorization')).toBe(`Bearer ${backingToken}`);
      expect(request.headers.get('x-kilocode-organizationid')).toBe('org_proxy');
      await expect(
        verifyRuntimeProxyAttestation({
          value: request.headers.get(RUNTIME_PROXY_ATTESTATION_HEADER),
          secret,
          audience: 'kilo-gateway',
          userId: 'usr_proxy',
          authorizationId: '11111111-1111-4111-8111-111111111111',
          resourceId: 'workspace_proxy',
          bearer: backingToken,
        })
      ).resolves.toBe(true);
      return new Response('ok');
    });
    vi.stubGlobal('fetch', upstream);
    try {
      const response = await fetchWorker(
        new Request('https://worker.test/api/runtime-credential-proxy/exa/api/exa/search', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${await handle()}`,
            'Content-Type': 'application/json',
          },
          body: '{}',
        }),
        env
      );
      expect(response.status).toBe(200);
      expect(upstream).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('validates the body-bound ingest identity before fetching upstream', async () => {
    const env = createEnv();
    const resolve = vi.fn().mockResolvedValue({
      token: jwt.sign({ exp: 4_000_000_000 }, secret),
      runtimeAuthorization: {
        userId: 'usr_proxy',
        authorizationId: '11111111-1111-4111-8111-111111111111',
        resourceId: 'workspace_proxy',
      },
    });
    env.SANDBOX_SESSION.get.mockReturnValue({ resolveRuntimeCredentialProxyGrant: resolve });
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    const response = await fetchWorker(
      new Request('https://worker.test/api/runtime-credential-proxy/ingest/api/session', {
        method: 'POST',
        headers: { Authorization: `Bearer ${await handle()}`, 'Content-Type': 'application/json' },
        body: '{"sessionId":"other"}',
      }),
      env
    );
    expect(response.status).toBe(404);
    expect(upstream).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it.each(['explicit', 'facade'] as const)(
    'bootstraps and ingests descendants through the scoped binding via %s routing',
    async routing => {
      const root = 'ses_12345678901234567890123456';
      const child = 'ses_abcdefghijklmnopqrstuvwxyz';
      const grandchild = 'ses_ABCDEFGHIJKLMNOPQRSTUVWXYZ';
      const token = jwt.sign({ exp: 4_000_000_000 }, secret);
      const binding = vi.fn(async (request: Request) => {
        expect(request.headers.get('Authorization')).toBe(`Bearer ${token}`);
        // The binding's `props.caller` identifies the facade; no shared secret is forwarded.
        expect(request.headers.get('X-Internal-Secret')).toBeNull();
        expect(request.headers.get('X-Kilo-Cloud-Agent-Session')).toBe('workspace_proxy');
        expect(request.headers.get('X-Kilo-Root-Session')).toBe(root);
        expect(request.headers.get('X-Kilo-Session-Scope-Protocol')).toBe('1');
        expect(request.headers.get('X-Kilo-Trusted-Session-Lineage')).toBeNull();
        expect(request.headers.get('Cookie')).toBeNull();
        expect(request.headers.get('X-API-Key')).toBeNull();
        expect(request.redirect).toBe('manual');
        expect(
          await verifyRuntimeProxyAttestation({
            value: request.headers.get(RUNTIME_PROXY_ATTESTATION_HEADER),
            secret,
            audience: 'session-ingest',
            userId: 'usr_proxy',
            authorizationId: '11111111-1111-4111-8111-111111111111',
            resourceId: 'workspace_proxy',
            bearer: token,
          })
        ).toBe(true);
        return new Response('ok', { headers: { 'Set-Cookie': 'unsafe=1' } });
      });
      const env = Object.assign(createEnv(), {
        WORKER_URL: 'https://worker.test/runtime',
        SESSION_INGEST: { fetch: binding },
      });
      env.SANDBOX_SESSION.get.mockReturnValue({
        resolveRuntimeCredentialProxyGrant: vi.fn().mockResolvedValue({
          token,
          runtimeAuthorization: {
            userId: 'usr_proxy',
            authorizationId: '11111111-1111-4111-8111-111111111111',
            resourceId: 'workspace_proxy',
          },
        }),
      });
      const upstream = vi.fn();
      vi.stubGlobal('fetch', upstream);
      try {
        const authorization = `Bearer ${await handle(root)}`;
        const requests = [
          ['/api/session', { sessionId: child }],
          ['/api/session', { sessionId: grandchild, parentSessionId: child }],
          [`/api/session/${child}/ingest?v=2`, { data: [] }],
          [`/api/session/${grandchild}/ingest?v=2`, { data: [] }],
        ] as const;
        for (const [path, body] of requests) {
          const prefix = routing === 'facade' ? '/runtime' : '/api/runtime-credential-proxy/ingest';
          const response = await fetchWorker(
            new Request(`https://worker.test${prefix}${path}`, {
              method: 'POST',
              headers: {
                Authorization: authorization,
                'Content-Type': 'application/json',
                'X-Internal-Secret': 'forged-secret',
                'X-Kilo-Root-Session': grandchild,
                'X-Kilo-Cloud-Agent-Session': 'workspace_unrelated',
                'X-Kilo-Session-Scope-Protocol': '999',
                'X-Kilo-Trusted-Session-Lineage': '1',
                [RUNTIME_PROXY_ATTESTATION_HEADER]: 'forged-proof',
                Cookie: 'unsafe=1',
                'X-API-Key': 'forged-key',
              },
              body: JSON.stringify(body),
            }),
            env
          );
          expect(response.status).toBe(200);
          expect(response.headers.get('Set-Cookie')).toBeNull();
        }
        expect(binding.mock.calls.map(([request]) => new URL(request.url).pathname)).toEqual([
          '/internal/cloud-agent/v1/session',
          '/internal/cloud-agent/v1/session',
          `/internal/cloud-agent/v1/session/${child}/ingest`,
          `/internal/cloud-agent/v1/session/${grandchild}/ingest`,
        ]);
        for (const [index, [request]] of binding.mock.calls.entries()) {
          expect(await request.text()).toBe(JSON.stringify(requests[index]?.[1]));
          if (index >= 2) expect(new URL(request.url).search).toBe('?v=2');
        }
        expect(upstream).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    }
  );

  it('forwards the scoped session call over the binding with no internal secret', async () => {
    const root = 'ses_12345678901234567890123456';
    const token = jwt.sign({ exp: 4_000_000_000 }, secret);
    const readSecret = vi.fn(async () => 'internal-secret');
    const binding = vi.fn(async (request: Request) => {
      expect(request.headers.get('Authorization')).toBe(`Bearer ${token}`);
      expect(request.headers.get('X-Internal-Secret')).toBeNull();
      expect(request.headers.get('X-Kilo-Cloud-Agent-Session')).toBe('workspace_proxy');
      return new Response('ok');
    });
    const env = Object.assign(createEnv(), {
      INTERNAL_API_SECRET_PROD: { get: readSecret },
      SESSION_INGEST: { fetch: binding },
    });
    env.SANDBOX_SESSION.get.mockReturnValue({
      resolveRuntimeCredentialProxyGrant: vi.fn().mockResolvedValue({
        token,
        runtimeAuthorization: {
          userId: 'usr_proxy',
          authorizationId: '11111111-1111-4111-8111-111111111111',
          resourceId: 'workspace_proxy',
        },
      }),
    });
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    try {
      const response = await fetchWorker(
        new Request('https://worker.test/api/runtime-credential-proxy/ingest/api/session', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${await handle(root)}`,
            'Content-Type': 'application/json',
            'X-Internal-Secret': 'forged-secret',
          },
          body: JSON.stringify({ sessionId: 'ses_abcdefghijklmnopqrstuvwxyz' }),
        }),
        env
      );
      expect(response.status).toBe(200);
      expect(binding).toHaveBeenCalledTimes(1);
      expect(readSecret).not.toHaveBeenCalled();
      expect(upstream).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('preserves root public routes and denies unsafe descendant routes without forwarding', async () => {
    const root = 'ses_12345678901234567890123456';
    const child = 'ses_abcdefghijklmnopqrstuvwxyz';
    const binding = vi.fn();
    const env = Object.assign(createEnv(), {
      WORKER_URL: 'https://worker.test',
      INTERNAL_API_SECRET_PROD: { get: async () => 'internal-secret' },
      SESSION_INGEST: { fetch: binding },
    });
    env.SANDBOX_SESSION.get.mockReturnValue({
      resolveRuntimeCredentialProxyGrant: vi.fn().mockResolvedValue({
        token: jwt.sign({ exp: 4_000_000_000 }, secret),
        runtimeAuthorization: {
          userId: 'usr_proxy',
          authorizationId: '11111111-1111-4111-8111-111111111111',
          resourceId: 'workspace_proxy',
        },
      }),
    });
    const upstream = vi.fn().mockImplementation(async () => new Response('ok'));
    vi.stubGlobal('fetch', upstream);
    try {
      const authorization = `Bearer ${await handle(root)}`;
      for (const [method, path, body] of [
        ['POST', '/api/session', JSON.stringify({ sessionId: root })],
        ['POST', `/api/session/${root}/ingest`, '{}'],
        ['GET', `/api/session/${root}/export`, undefined],
        ['POST', `/api/session/${root}/title`, '{}'],
      ] as const) {
        const response = await fetchWorker(
          new Request(`https://worker.test${path}`, {
            method,
            headers: { Authorization: authorization, 'Content-Type': 'application/json' },
            body,
          }),
          env
        );
        expect(response.status).toBe(200);
      }
      expect(upstream).toHaveBeenCalledTimes(4);
      for (const [method, path, body] of [
        ['GET', `/api/session/${child}/export`, undefined],
        ['POST', `/api/session/${child}/title`, '{}'],
        ['GET', `/api/session/${child}/ingest`, undefined],
        ['PUT', `/api/session/${child}/ingest`, '{}'],
        ['POST', `/api/session/${child}/ingest/`, '{}'],
        ['POST', `/api/session/${child}%252fother/ingest`, '{}'],
        ['POST', '/api/session', JSON.stringify({ sessionId: child, extra: true })],
        ['POST', '/api/session', JSON.stringify({ sessionId: child, parentSessionId: 'other' })],
        ['POST', '/api/session', '{'],
        ['POST', '/api/session', ' '.repeat(8193)],
      ] as const) {
        const response = await fetchWorker(
          new Request(`https://worker.test${path}`, {
            method,
            headers: { Authorization: authorization, 'Content-Type': 'application/json' },
            body,
          }),
          env
        );
        expect(response.status).toBe(404);
      }
      expect(upstream).toHaveBeenCalledTimes(4);
      expect(binding).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('emits the upstream status for a failed model-proxy request', async () => {
    const env = Object.assign(createEnv(), { WORKER_URL: 'https://worker.test' });
    const resolve = vi.fn().mockResolvedValue({
      token: 'https://api.kilo.ai:backing-token',
      runtimeAuthorization: {
        userId: 'usr_proxy',
        authorizationId: '11111111-1111-4111-8111-111111111111',
        resourceId: 'workspace_proxy',
      },
    });
    env.SANDBOX_SESSION.get.mockReturnValue({ resolveRuntimeCredentialProxyGrant: resolve });
    const upstream = vi.fn().mockResolvedValue(
      new Response('<html><head><title>403 Forbidden</title></head></html>', {
        status: 403,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          Server: 'Vercel',
          'X-Vercel-Id': 'fra1::abc-123',
          'X-Vercel-Mitigated': 'deny',
        },
      })
    );
    vi.stubGlobal('fetch', upstream);
    try {
      const response = await fetchWorker(
        new Request(
          'https://worker.test/api/runtime-credential-proxy/provider/api/openrouter/chat/completions',
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${await handle()}`,
              'Content-Type': 'application/json',
            },
            body: '{}',
          }
        ),
        env
      );
      expect(response.status).toBe(403);
      await expect(response.text()).resolves.toBe(
        '<html><head><title>403 Forbidden</title></head></html>'
      );
      expect(upstream).toHaveBeenCalledOnce();
      expect(loggerWithFieldsMock).toHaveBeenCalledTimes(1);
      expect(loggerWithFieldsMock).toHaveBeenCalledWith({
        logTag: 'runtime_proxy_request_failed',
        upstreamAttempted: true,
        upstreamStatus: 403,
        upstreamServer: 'Vercel',
        upstreamContentType: 'text/html; charset=utf-8',
        upstreamVercelId: 'fra1::abc-123',
        upstreamVercelMitigated: 'deny',
        upstreamErrorExcerpt: '403 Forbidden',
        proxyRoute: 'provider',
        requestMethod: 'POST',
        pathShape: '/api/openrouter/chat/completions',
        sessionId: 'workspace_proxy',
        kiloSessionId: 'kilo_proxy',
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('emits one bounded route diagnostic for a path outside the allowlist', async () => {
    const env = Object.assign(createEnv(), { WORKER_URL: 'https://worker.test' });
    env.SANDBOX_SESSION.get.mockReturnValue({
      resolveRuntimeCredentialProxyGrant: vi.fn().mockResolvedValue({
        token: 'https://api.kilo.ai:backing-token',
        organizationId: 'org_proxy',
        runtimeAuthorization: {
          userId: 'usr_proxy',
          authorizationId: '11111111-1111-4111-8111-111111111111',
          resourceId: 'workspace_proxy',
        },
      }),
    });
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    const otherOrganizationId = '22222222-2222-4222-8222-222222222222';
    try {
      const proxyHandle = await handle();
      for (const [method, path, pathShape] of [
        [
          'GET',
          `/api/openrouter/organizations/${otherOrganizationId}/models?apiKey=sk-query-secret`,
          '/api/openrouter/organizations/:id/models',
        ],
        [
          'DELETE',
          '/api/openrouter/organizations/org_proxy/models',
          '/api/openrouter/organizations/:organizationId/models',
        ],
      ] as const) {
        loggerWithFieldsMock.mockClear();
        const response = await fetchWorker(
          new Request(`https://worker.test${path}`, {
            method,
            headers: { Authorization: `Bearer ${proxyHandle}` },
          }),
          env
        );
        expect(response.status).toBe(404);
        expect(loggerWithFieldsMock).toHaveBeenCalledTimes(1);
        expect(loggerWithFieldsMock).toHaveBeenCalledWith({
          logTag: 'runtime_proxy_request_failed',
          upstreamAttempted: false,
          rejectionStage: 'route',
          proxyRoute: 'provider',
          requestMethod: method,
          pathShape,
          sessionId: 'workspace_proxy',
          kiloSessionId: 'kilo_proxy',
        });
        const serialized = JSON.stringify(loggerWithFieldsMock.mock.calls[0]?.[0]);
        for (const sensitive of [
          otherOrganizationId,
          'org_proxy',
          'apiKey',
          'sk-query-secret',
          'backing-token',
          proxyHandle,
        ]) {
          expect(serialized).not.toContain(sensitive);
        }
      }
      expect(upstream).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('emits no diagnostic for a successful model-proxy request', async () => {
    const env = Object.assign(createEnv(), { WORKER_URL: 'https://worker.test' });
    env.SANDBOX_SESSION.get.mockReturnValue({
      resolveRuntimeCredentialProxyGrant: vi.fn().mockResolvedValue({
        token: 'https://api.kilo.ai:backing-token',
        runtimeAuthorization: {
          userId: 'usr_proxy',
          authorizationId: '11111111-1111-4111-8111-111111111111',
          resourceId: 'workspace_proxy',
        },
      }),
    });
    const upstream = vi.fn().mockResolvedValue(new Response('ok'));
    vi.stubGlobal('fetch', upstream);
    try {
      const response = await fetchWorker(
        new Request(
          'https://worker.test/api/runtime-credential-proxy/provider/api/openrouter/chat/completions',
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${await handle()}`,
              'Content-Type': 'application/json',
            },
            body: '{}',
          }
        ),
        env
      );
      expect(response.status).toBe(200);
      expect(loggerWithFieldsMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('attempts no upstream and emits no upstream diagnostic when credential resolution rejects', async () => {
    const env = Object.assign(createEnv(), { WORKER_URL: 'https://worker.test' });
    env.SANDBOX_SESSION.get.mockReturnValue({
      resolveRuntimeCredentialProxyGrant: vi.fn().mockResolvedValue(null),
    });
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    try {
      const response = await fetchWorker(
        new Request(
          'https://worker.test/api/runtime-credential-proxy/provider/api/openrouter/chat/completions',
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${await handle()}`,
              'Content-Type': 'application/json',
            },
            body: '{}',
          }
        ),
        env
      );
      expect(response.status).toBe(401);
      await expect(response.text()).resolves.toBe('Unauthorized');
      expect(upstream).not.toHaveBeenCalled();
      expect(loggerWithFieldsMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('server /trpc body limit', () => {
  function streamed(bytes: number): ReadableStream<Uint8Array> {
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    return new ReadableStream({
      pull(controller) {
        if (sent >= bytes) return controller.close();
        sent += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });
  }

  it.each([
    ['declared', { 'Content-Length': String(TRPC_MAX_BODY_BYTES + 1) }, 1],
    ['streamed', {}, TRPC_MAX_BODY_BYTES + 1],
  ])('refuses a %s body over the limit', async (_name, headers, bytes) => {
    vi.mocked(authMiddleware).mockImplementationOnce(async (_c, next) => {
      await next();
    });
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      headers: { Authorization: `Bearer ${signKiloToken()}`, ...headers },
      body: streamed(bytes),
      duplex: 'half',
    };

    const response = await fetchWorker(
      new Request('http://worker.test/trpc/prepareSession', init),
      createEnv()
    );

    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({
      error: { data: { code: 'PAYLOAD_TOO_LARGE', httpStatus: 413 } },
    });
  });
});

describe('server /kilo facade route', () => {
  it.each([
    ['another environment', { env: 'development' }],
    ['no environment', {}],
  ])('refuses a legacy bearer that names %s', async (_name, claims) => {
    const env = { ...createEnv(), ENVIRONMENT: 'production' };
    const token = jwt.sign(
      { version: 3, kiloUserId: 'usr_facade', apiTokenPepper: null, ...claims },
      secret,
      { algorithm: 'HS256' }
    );
    const response = await fetchWorker(
      new Request('http://worker.test/kilo/session', {
        headers: { Authorization: `Bearer ${token}` },
      }),
      env
    );
    expect(response.status).toBe(401);
    expect(env.USER_KILO_FACADE.get).not.toHaveBeenCalled();
  });

  it('admits a valid legacy bearer before facade dispatch', async () => {
    const env = createEnv();
    const facadeFetch = vi.fn(async () => new Response('[]'));
    env.USER_KILO_FACADE.get.mockReturnValue({ fetch: facadeFetch });
    const response = await fetchWorker(
      new Request('http://worker.test/kilo/session', {
        headers: { Authorization: `Bearer ${signKiloToken('usr_facade')}` },
      }),
      env
    );
    expect(response.status).toBe(200);
    expect(facadeFetch).toHaveBeenCalledTimes(1);
  });

  for (const path of ['/kilo', '/kilo/event', '/kilo/cloud-agent/event']) {
    it(`returns 401 before facade dispatch when auth is missing for ${path}`, async () => {
      const env = createEnv();

      const response = await fetchWorker(new Request(`http://worker.test${path}`), env);

      expect(response.status).toBe(401);
      expect(env.USER_KILO_FACADE.idFromName).not.toHaveBeenCalled();
      expect(env.USER_KILO_FACADE.get).not.toHaveBeenCalled();
    });
  }

  it('routes the authenticated root facade path through its explicit registration', async () => {
    const env = createEnv();
    const facadeFetch = vi.fn<(request: Request) => Promise<Response>>(
      async () => new Response('facade root response', { status: 209 })
    );
    env.USER_KILO_FACADE.idFromName.mockReturnValue('facade-id');
    env.USER_KILO_FACADE.get.mockReturnValue({ fetch: facadeFetch });
    const token = signKiloToken('usr_facade');

    const response = await fetchWorker(
      new Request('http://worker.test/kilo', {
        headers: { Authorization: `Bearer ${token}` },
      }),
      env
    );

    expect(response.status).toBe(209);
    expect(facadeFetch).toHaveBeenCalledOnce();
    expect(new URL(facadeFetch.mock.calls[0][0].url).pathname).toBe('/kilo');
  });

  it('emits hosted_cli legacy user auth telemetry for legacy /kilo/* requests', async () => {
    resetUserAuthObservation();
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const env = createEnv();
      const facadeFetch = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
      env.USER_KILO_FACADE.idFromName.mockReturnValue('facade-id');
      env.USER_KILO_FACADE.get.mockReturnValue({ fetch: facadeFetch });

      const response = await fetchWorker(
        new Request('http://worker.test/kilo/session', {
          headers: { Authorization: `Bearer ${signKiloToken('usr_facade')}` },
        }),
        env
      );

      expect(response.status).toBe(200);
      const userAuthLines = info.mock.calls
        .map(call => {
          if (typeof call[0] !== 'string') return null;
          try {
            return JSON.parse(call[0]) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .filter(line => line?.event === USER_AUTH_OBSERVATION_EVENT);
      expect(userAuthLines).toEqual([
        expect.objectContaining({
          event: USER_AUTH_OBSERVATION_EVENT,
          v: 1,
          receiver: 'cloud-agent-next',
          route: 'hosted_cli',
          kind: 'legacy',
          count: 1,
        }),
      ]);
    } finally {
      info.mockRestore();
      resetUserAuthObservation();
    }
  });

  it.each([
    ['a matching audience string', 'cloud-agent-next'],
    ['a matching audience array', ['another-resource', 'cloud-agent-next']],
  ])('accepts $0 before routing through the facade', async (_name, audience) => {
    const env = createEnv();
    const facadeFetch = vi.fn().mockResolvedValue(new Response('facade response', { status: 209 }));
    env.USER_KILO_FACADE.idFromName.mockReturnValue('facade-id');
    env.USER_KILO_FACADE.get.mockReturnValue({ fetch: facadeFetch });
    const token = signKiloTokenWithAudience(audience, 'usr_facade');

    const response = await fetchWorker(
      new Request('http://worker.test/kilo', { headers: { Authorization: `Bearer ${token}` } }),
      env
    );

    expect(response.status).toBe(209);
    expect(env.USER_KILO_FACADE.idFromName).toHaveBeenCalledWith('usr_facade');
    expect(facadeFetch).toHaveBeenCalledOnce();
  });

  it.each([
    ['a different explicit audience', 'another-resource'],
    ['a malformed explicit audience', []],
  ])('rejects $0 before facade dispatch', async (_name, audience) => {
    const env = createEnv();
    const token = signKiloTokenWithAudience(audience, 'usr_facade');

    const response = await fetchWorker(
      new Request('http://worker.test/kilo', { headers: { Authorization: `Bearer ${token}` } }),
      env
    );

    expect(response.status).toBe(401);
    expect(env.USER_KILO_FACADE.idFromName).not.toHaveBeenCalled();
    expect(env.USER_KILO_FACADE.get).not.toHaveBeenCalled();
  });

  it('routes valid bearer-authenticated requests to the per-user facade without public credentials', async () => {
    const env = createEnv();
    const facadeFetch = vi.fn<(request: Request) => Promise<Response>>(
      async () => new Response('facade response', { status: 209 })
    );
    env.USER_KILO_FACADE.idFromName.mockReturnValue('facade-id');
    env.USER_KILO_FACADE.get.mockReturnValue({ fetch: facadeFetch });
    const token = signKiloToken('usr_facade');

    const request = new Request(
      'http://worker.test/kilo/session/ses_12345678901234567890123456/message',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          Cookie: 'session=secret',
          'Content-Type': 'application/json',
          'x-kilo-facade-user-id': 'usr_attacker',
          'x-kilo-facade-auth-token': 'attacker-token',
        },
        body: JSON.stringify({ ok: true }),
      }
    );
    const response = await fetchWorker(request, env);

    expect(response.status).toBe(209);
    expect(env.USER_KILO_FACADE.idFromName).toHaveBeenCalledWith('usr_facade');
    expect(env.USER_KILO_FACADE.get).toHaveBeenCalledWith('facade-id');
    expect(facadeFetch).toHaveBeenCalledOnce();

    const forwarded = facadeFetch.mock.calls[0][0];
    expect(forwarded.headers.get('authorization')).toBeNull();
    expect(forwarded.headers.get('cookie')).toBeNull();
    expect(forwarded.headers.get('x-kilo-facade-user-id')).toBe('usr_facade');
    expect(forwarded.headers.get('x-kilo-facade-auth-token')).toBe(token);
    expect(forwarded.headers.get('content-type')).toBe('application/json');
    await expect(forwarded.text()).resolves.toBe('{"ok":true}');
    expect(request.headers.get('authorization')).toBe(`Bearer ${token}`);
    expect(request.headers.get('cookie')).toBe('session=secret');
    expect(request.headers.get('x-kilo-facade-user-id')).toBe('usr_attacker');
    expect(request.headers.get('x-kilo-facade-auth-token')).toBe('attacker-token');
  });

  function mockLegacyAuthDb(state: {
    pepper?: string | null;
    blockedAt?: string | null;
    blockedReason?: string | null;
    deviceSessionActive?: boolean;
    orgAccessible?: boolean;
    error?: Error | null;
  }) {
    getWorkerDbMock.mockImplementation(() => ({
      select: (fields: Record<string, unknown> = {}) => ({
        from: () => {
          const membershipChain = {
            leftJoin: () => membershipChain,
            where: () => ({
              limit: async () => {
                if (state.error) throw state.error;
                return state.orgAccessible ? [{ directRole: 'member', inheritedRole: null }] : [];
              },
            }),
          };
          return {
            ...membershipChain,
            where: () => ({
              limit: async () => {
                if (state.error) throw state.error;
                return [
                  {
                    api_token_pepper: state.pepper ?? null,
                    blocked_at: state.blockedAt ?? null,
                    blocked_reason: state.blockedReason ?? null,
                    ...('device_session_active' in fields
                      ? {
                          device_session_active: state.deviceSessionActive ?? true,
                          checked_at: new Date(),
                        }
                      : {}),
                  },
                ];
              },
            }),
          };
        },
      }),
    }));
  }

  async function openLegacyKiloStream(options: {
    path?: '/kilo/event' | '/kilo/global/event' | '/kilo/cloud-agent/event';
    claims?: Record<string, unknown>;
    frames: string[];
  }) {
    const env = createEnv();
    const cancelled = vi.fn();
    const upstream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const frame of options.frames) {
          controller.enqueue(new TextEncoder().encode(frame));
        }
      },
      cancel: cancelled,
    });
    env.USER_KILO_FACADE.idFromName.mockReturnValue('facade-id');
    env.USER_KILO_FACADE.get.mockReturnValue({
      fetch: vi.fn(
        async () => new Response(upstream, { headers: { 'Content-Type': 'text/event-stream' } })
      ),
    });
    const token = jwt.sign(
      {
        version: 3,
        kiloUserId: 'usr_facade',
        apiTokenPepper: null,
        ...options.claims,
      },
      secret,
      { algorithm: 'HS256' }
    );
    const response = await fetchWorker(
      new Request(`http://worker.test${options.path ?? '/kilo/event'}`, {
        headers: { Authorization: `Bearer ${token}` },
      }),
      env
    );
    expect(response.status).toBe(200);
    if (!response.body) throw new Error('Expected a stream');
    return { response, cancelled, reader: response.body.getReader() };
  }

  it('keeps a valid 30-day legacy /kilo stream open across revalidation without per-frame DB lookups', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date('2026-12-23T00:00:00.000Z'));
    const decoder = new TextDecoder();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const now = Math.floor(Date.now() / 1000);
      const opened = await openLegacyKiloStream({
        path: '/kilo/event',
        claims: { exp: now + 30 * 24 * 60 * 60 },
        frames: ['data: one\n\n', 'data: two\n\n', 'data: three\n\n'],
      });
      ({ reader } = opened);
      expect(decoder.decode((await reader.read()).value)).toBe('data: one\n\n');
      // Advance briefly to verify 30-day expiry (> 2^31 - 1 ms) does not overflow setTimeout.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(decoder.decode((await reader.read()).value)).toBe('data: two\n\n');
      expect(getWorkerDbMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(decoder.decode((await reader.read()).value)).toBe('data: three\n\n');
      expect(getWorkerDbMock).toHaveBeenCalledTimes(2);
      expect(opened.cancelled).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      await reader?.cancel();
    }
  });

  it.each(['/kilo/event', '/kilo/global/event', '/kilo/cloud-agent/event'] as const)(
    'closes %s on the next frame after legacy token expiration without revalidating the DB',
    async path => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const start = Date.parse('2026-12-23T00:00:00.000Z');
      vi.setSystemTime(start);
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      try {
        const opened = await openLegacyKiloStream({
          path,
          claims: { exp: Math.floor(start / 1000) + 5 },
          frames: ['data: connected\n\n', 'data: after-expiry\n\n'],
        });
        ({ reader } = opened);
        expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: connected\n\n');
        expect(getWorkerDbMock).toHaveBeenCalledTimes(1);
        vi.setSystemTime(start + 6_000);
        expect(await reader.read()).toMatchObject({ done: true });
        expect(opened.cancelled).toHaveBeenCalledOnce();
        expect(getWorkerDbMock).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
        await reader?.cancel();
      }
    }
  );

  it('closes an idle legacy /kilo stream at token expiration without waiting for another frame', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const start = Date.parse('2026-12-23T00:00:00.000Z');
    vi.setSystemTime(start);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const opened = await openLegacyKiloStream({
        path: '/kilo/event',
        claims: { exp: Math.floor(start / 1000) + 5 },
        frames: ['data: connected\n\n'],
      });
      ({ reader } = opened);
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: connected\n\n');
      const idle = reader.read();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await idle).toMatchObject({ done: true });
      expect(opened.cancelled).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      await reader?.cancel();
    }
  });

  it.each(['/kilo/event', '/kilo/global/event', '/kilo/cloud-agent/event'] as const)(
    'closes %s when the legacy token pepper is rotated',
    async path => {
      const state = { pepper: 'pepper-1' };
      mockLegacyAuthDb(state);
      vi.useFakeTimers({ toFake: ['Date'] });
      const start = Date.parse('2026-12-23T00:00:00.000Z');
      vi.setSystemTime(start);
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      try {
        const opened = await openLegacyKiloStream({
          path,
          claims: { apiTokenPepper: 'pepper-1', exp: Math.floor(start / 1000) + 3600 },
          frames: ['data: connected\n\n', 'data: after-pepper-rotation\n\n'],
        });
        ({ reader } = opened);
        expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: connected\n\n');
        state.pepper = 'pepper-2';
        vi.setSystemTime(start + 31_000);
        expect(await reader.read()).toMatchObject({ done: true });
        expect(opened.cancelled).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
        await reader?.cancel();
      }
    }
  );

  it('closes an idle legacy /kilo stream after the account is blocked without waiting for a frame', async () => {
    const state: { blockedReason: string | null } = { blockedReason: null };
    mockLegacyAuthDb(state);
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const start = Date.parse('2026-12-23T00:00:00.000Z');
    vi.setSystemTime(start);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const opened = await openLegacyKiloStream({
        path: '/kilo/event',
        frames: ['data: connected\n\n'],
      });
      ({ reader } = opened);
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: connected\n\n');
      state.blockedReason = 'revoked';
      const idle = reader.read();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await idle).toMatchObject({ done: true });
      expect(opened.cancelled).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      await reader?.cancel();
    }
  });

  it('closes a legacy /kilo stream after device session revocation', async () => {
    const state = { deviceSessionActive: true };
    mockLegacyAuthDb(state);
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.parse('2026-12-23T00:00:00.000Z');
    vi.setSystemTime(start);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const opened = await openLegacyKiloStream({
        path: '/kilo/event',
        claims: {
          deviceSessionId: '22222222-2222-4222-8222-222222222222',
          exp: Math.floor(start / 1000) + 3600,
        },
        frames: ['data: connected\n\n', 'data: after-device-revocation\n\n'],
      });
      ({ reader } = opened);
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: connected\n\n');
      state.deviceSessionActive = false;
      vi.setSystemTime(start + 31_000);
      expect(await reader.read()).toMatchObject({ done: true });
      expect(opened.cancelled).toHaveBeenCalledOnce();
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
      await reader?.cancel();
    }
  });

  it('closes a legacy /kilo stream after organization membership removal', async () => {
    const state = { orgAccessible: true };
    mockLegacyAuthDb(state);
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.parse('2026-12-23T00:00:00.000Z');
    vi.setSystemTime(start);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const opened = await openLegacyKiloStream({
        path: '/kilo/event',
        claims: {
          organizationId: '11111111-1111-4111-8111-111111111111',
          exp: Math.floor(start / 1000) + 3600,
        },
        frames: ['data: connected\n\n', 'data: after-org-removal\n\n'],
      });
      ({ reader } = opened);
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: connected\n\n');
      state.orgAccessible = false;
      vi.setSystemTime(start + 31_000);
      expect(await reader.read()).toMatchObject({ done: true });
      expect(opened.cancelled).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      await reader?.cancel();
    }
  });

  it('fails closed when legacy /kilo stream revalidation hits a database error', async () => {
    const state: { error: Error | null } = { error: null };
    mockLegacyAuthDb(state);
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.parse('2026-12-23T00:00:00.000Z');
    vi.setSystemTime(start);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const opened = await openLegacyKiloStream({
        path: '/kilo/event',
        frames: ['data: connected\n\n', 'data: after-db-error\n\n'],
      });
      ({ reader } = opened);
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: connected\n\n');
      state.error = new Error('database unavailable');
      vi.setSystemTime(start + 31_000);
      expect(await reader.read()).toMatchObject({ done: true });
      expect(opened.cancelled).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      await reader?.cancel();
    }
  });
});

describe('server /internal/* credential mode', () => {
  const routes: Array<[string, string]> = [
    ['GET', '/internal/code-review/billing/user/usr_1'],
    ['GET', '/internal/containers/billing/user/usr_1/standard-1'],
    ['POST', '/internal/streams/close'],
    ['POST', '/internal/widgets/approval-key'],
    ['POST', '/internal/widgets/approval-keys'],
  ];

  it.each(routes)('%s %s refuses the shared secret under sts-only', async (method, path) => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const env = {
      ...createEnv(),
      ENVIRONMENT: 'production',
      STS_ENVIRONMENT: 'production',
    };
    const response = await fetchWorker(
      new Request(`http://worker.test${path}`, {
        method,
        headers: { 'x-internal-api-key': 'test-internal-secret' },
      }),
      env
    );

    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain(
      'resource_metadata="https://cloud-agent-next.kilosessions.ai/.well-known/oauth-protected-resource/internal"'
    );
    expect(getPgDbMock).not.toHaveBeenCalled();
  });

  it('routes the challenge metadata URL to the scoped STS metadata of the enabled guards', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const env = {
      ...createEnv(),
      STS_ENVIRONMENT: 'production',
    };
    const challenge = await fetchWorker(
      new Request('http://worker.test/internal/streams/close', {
        method: 'POST',
        headers: { 'x-kilo-service-authorization': 'Bearer not-a-token' },
      }),
      env
    );
    const metadataUrl = /resource_metadata="([^"]+)"/.exec(
      challenge.headers.get('www-authenticate') ?? ''
    )?.[1];
    expect(metadataUrl).toBe(
      'https://cloud-agent-next.kilosessions.ai/.well-known/oauth-protected-resource/internal'
    );

    const metadata = await fetchWorker(new Request(metadataUrl ?? ''), env);
    expect(metadata.status).toBe(200);
    expect(metadata.headers.get('cache-control')).toBe('public, max-age=300');
    await expect(metadata.json()).resolves.toEqual({
      resource: 'https://cloud-agent-next.kilosessions.ai/internal',
      authorization_servers: ['https://sts.kilo-sts.dev'],
      scopes_supported: [
        'cloud-agent-next:code-review-billing.read',
        'cloud-agent-next:container-billing.read',
        'cloud-agent-next:byoc.aws-setup',
        'cloud-agent-next:streams.close',
        'cloud-agent-next:widget-approval-key.read',
        'cloud-agent-next:session.prepare',
        'cloud-agent-next:session.update',
        'cloud-agent-next:session.cleanup',
        'cloud-agent-next:balance.bypass',
      ],
    });
  });

  it('serves STS metadata only for a configured environment, and never at the root user-metadata path', async () => {
    const metadata =
      'https://cloud-agent-next.kilosessions.ai/.well-known/oauth-protected-resource';
    const legacy = await fetchWorker(new Request(`${metadata}/internal`), createEnv());
    expect(legacy.status).toBe(404);
    // An explicit local issuer opens the loopback resource and names that same issuer.
    const local = await fetchWorker(new Request(`${metadata}/internal`), {
      ...createEnv(),
      ENVIRONMENT: 'development',
      STS_ENVIRONMENT: 'development',
      STS_ISSUER: 'http://localhost:8825',
    });
    expect(local.status).toBe(200);
    expect(await local.json()).toMatchObject({
      resource: 'http://localhost:8794/internal',
      authorization_servers: ['http://localhost:8825'],
    });
    const root = await fetchWorker(new Request(metadata), {
      ...createEnv(),
      ENVIRONMENT: 'production',
      STS_ENVIRONMENT: 'production',
    });
    expect(root.status).toBe(404);
  });
});

describe('server /internal/streams/close', () => {
  it('rejects without the internal API key', async () => {
    const env = createEnv();
    const response = await fetchWorker(
      new Request('http://worker.test/internal/streams/close', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ userId: 'usr_removed', organizationId: 'org_1' }),
      }),
      env
    );

    expect(response.status).toBe(401);
    expect(getPgDbMock).not.toHaveBeenCalled();
  });

  it('rejects with an incorrect internal API key', async () => {
    const env = createEnv();
    const response = await fetchWorker(
      new Request('http://worker.test/internal/streams/close', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-internal-api-key': 'wrong-key',
        },
        body: JSON.stringify({ userId: 'usr_removed', organizationId: 'org_1' }),
      }),
      env
    );

    expect(response.status).toBe(401);
    expect(getPgDbMock).not.toHaveBeenCalled();
  });

  it('rejects a malformed body', async () => {
    const env = createEnv();
    const response = await fetchWorker(
      new Request('http://worker.test/internal/streams/close', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-internal-api-key': 'test-internal-secret',
        },
        body: JSON.stringify({ userId: 'usr_removed' }),
      }),
      env
    );

    expect(response.status).toBe(400);
    expect(getPgDbMock).not.toHaveBeenCalled();
  });

  it('closes org stream sockets for every matching session', async () => {
    const env = createEnv();
    const closeOrgStreams = vi.fn().mockResolvedValue(1);
    env.SANDBOX_SESSION.idFromName.mockReturnValue('do-id');
    env.SANDBOX_SESSION.get.mockReturnValue({ closeOrgStreams });
    const firstSessionId = 'workspace_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const secondSessionId = 'workspace_bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

    getPgDbMock.mockReturnValue({
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(async () => [
            { cloudAgentSessionId: firstSessionId },
            { cloudAgentSessionId: secondSessionId },
          ]),
        })),
      })),
    });

    const response = await fetchWorker(
      new Request('http://worker.test/internal/streams/close', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-internal-api-key': 'test-internal-secret',
        },
        body: JSON.stringify({ userId: 'usr_removed', organizationId: 'org_1' }),
      }),
      env
    );

    expect(response.status).toBe(204);
    expect(env.SANDBOX_SESSION.idFromName).toHaveBeenCalledWith(`usr_removed:${firstSessionId}`);
    expect(env.SANDBOX_SESSION.idFromName).toHaveBeenCalledWith(`usr_removed:${secondSessionId}`);
    expect(env.SANDBOX_SESSION.get).toHaveBeenCalledTimes(2);
    expect(closeOrgStreams).toHaveBeenCalledTimes(2);
    expect(closeOrgStreams).toHaveBeenCalledWith('org_1');
  });

  it('closes workspace_ org streams on SANDBOX_SESSION', async () => {
    const env = createEnv();
    const closeOrgStreams = vi.fn().mockResolvedValue(1);
    env.SANDBOX_SESSION.idFromName.mockReturnValue('control-do-id');
    env.SANDBOX_SESSION.get.mockReturnValue({ closeOrgStreams });

    getPgDbMock.mockReturnValue({
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(async () => [
            { cloudAgentSessionId: 'workspace_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' },
          ]),
        })),
      })),
    });

    const response = await fetchWorker(
      new Request('http://worker.test/internal/streams/close', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-internal-api-key': 'test-internal-secret',
        },
        body: JSON.stringify({ userId: 'usr_removed', organizationId: 'org_1' }),
      }),
      env
    );

    expect(response.status).toBe(204);
    expect(env.SANDBOX_SESSION.idFromName).toHaveBeenCalledWith(
      'usr_removed:workspace_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    );
    expect(closeOrgStreams).toHaveBeenCalledWith('org_1');
  });

  it('keeps closing other sessions when one close fails', async () => {
    const env = createEnv();
    const closeOrgStreams = vi
      .fn()
      .mockRejectedValueOnce(new Error('Durable Object unavailable'))
      .mockResolvedValueOnce(1);
    env.SANDBOX_SESSION.idFromName.mockReturnValue('do-id');
    env.SANDBOX_SESSION.get.mockReturnValue({ closeOrgStreams });
    const firstSessionId = 'workspace_cccccccc-cccc-cccc-cccc-cccccccccccc';
    const secondSessionId = 'workspace_dddddddd-dddd-dddd-dddd-dddddddddddd';

    getPgDbMock.mockReturnValue({
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(async () => [
            { cloudAgentSessionId: firstSessionId },
            { cloudAgentSessionId: secondSessionId },
          ]),
        })),
      })),
    });

    const response = await fetchWorker(
      new Request('http://worker.test/internal/streams/close', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-internal-api-key': 'test-internal-secret',
        },
        body: JSON.stringify({ userId: 'usr_removed', organizationId: 'org_1' }),
      }),
      env
    );

    // The removal itself already succeeded; a failed close for one session must
    // not skip the remaining sessions of the same member.
    expect(response.status).toBe(204);
    expect(closeOrgStreams).toHaveBeenCalledTimes(2);
  });

  it('starts every matching close before waiting for one to finish', async () => {
    const env = createEnv();
    const firstClose = Promise.withResolvers<number>();
    const closeOrgStreams = vi
      .fn()
      .mockReturnValueOnce(firstClose.promise)
      .mockResolvedValueOnce(1);
    env.SANDBOX_SESSION.idFromName.mockReturnValue('do-id');
    env.SANDBOX_SESSION.get.mockReturnValue({ closeOrgStreams });

    getPgDbMock.mockReturnValue({
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(async () => [
            { cloudAgentSessionId: 'workspace_eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee' },
            { cloudAgentSessionId: 'workspace_ffffffff-ffff-ffff-ffff-ffffffffffff' },
          ]),
        })),
      })),
    });

    const responsePromise = fetchWorker(
      new Request('http://worker.test/internal/streams/close', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-internal-api-key': 'test-internal-secret',
        },
        body: JSON.stringify({ userId: 'usr_removed', organizationId: 'org_1' }),
      }),
      env
    );

    // The first close never settles until it is released, so a second call can
    // arrive only when the handler does not wait for the first one.
    await vi.waitFor(() => expect(closeOrgStreams).toHaveBeenCalledTimes(2));
    firstClose.resolve(1);

    expect((await responsePromise).status).toBe(204);
  });

  it('holds the ninth close until the first wave of eight finishes', async () => {
    const env = createEnv();
    const heldCloses = Array.from({ length: 8 }, () => Promise.withResolvers<number>());
    const closeOrgStreams = vi.fn();
    for (const held of heldCloses) closeOrgStreams.mockReturnValueOnce(held.promise);
    closeOrgStreams.mockResolvedValue(1);
    env.SANDBOX_SESSION.idFromName.mockReturnValue('do-id');
    env.SANDBOX_SESSION.get.mockReturnValue({ closeOrgStreams });

    getPgDbMock.mockReturnValue({
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(async () =>
            Array.from({ length: 9 }, (_, index) => ({
              cloudAgentSessionId: `workspace_0000000${index}-0000-0000-0000-00000000000${index}`,
            }))
          ),
        })),
      })),
    });

    const responsePromise = fetchWorker(
      new Request('http://worker.test/internal/streams/close', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-internal-api-key': 'test-internal-secret',
        },
        body: JSON.stringify({ userId: 'usr_removed', organizationId: 'org_1' }),
      }),
      env
    );

    // The first eight closes never settle, so the request holds its wave and
    // the ninth session waits for it.
    await vi.waitFor(() => expect(closeOrgStreams).toHaveBeenCalledTimes(8));
    expect(closeOrgStreams).toHaveBeenCalledTimes(8);
    for (const held of heldCloses) held.resolve(1);

    expect((await responsePromise).status).toBe(204);
    expect(closeOrgStreams).toHaveBeenCalledTimes(9);
  });

  it('skips rows that do not name a control session', async () => {
    const env = createEnv();
    const closeOrgStreams = vi.fn().mockResolvedValue(0);
    env.SANDBOX_SESSION.idFromName.mockReturnValue('do-id');
    env.SANDBOX_SESSION.get.mockReturnValue({ closeOrgStreams });

    getPgDbMock.mockReturnValue({
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(async () => [
            { cloudAgentSessionId: null },
            { cloudAgentSessionId: 'agent_1' },
            { cloudAgentSessionId: 'agent_2' },
          ]),
        })),
      })),
    });

    const response = await fetchWorker(
      new Request('http://worker.test/internal/streams/close', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-internal-api-key': 'test-internal-secret',
        },
        body: JSON.stringify({ userId: 'usr_removed', organizationId: 'org_1' }),
      }),
      env
    );

    expect(response.status).toBe(204);
    expect(env.SANDBOX_SESSION.idFromName).not.toHaveBeenCalled();
    expect(closeOrgStreams).not.toHaveBeenCalled();
  });
});

describe('server /internal/widgets/approval-key', () => {
  const cloudAgentSessionId = 'workspace_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const kiloSessionId = 'ses_0123456789abcdefghijklmnop';
  // sha256(JSON.stringify([kiloSessionId, permissionId])), computed with node:crypto.
  const KEY_PER_WIDGET_1 = '5af2c75e8f72c8f988b4dddda11194e70bc8bab08c4b6abb9f9c6a5f8f34e099';
  const KEY_PER_WIDGET_2 = '841791022542364fd7f7a8c347f13bd075c52134170cb9dc5d6c81e8c7c1a485';

  function approvalKeyRequest(body: unknown, internalKey: string | null = 'test-internal-secret') {
    return new Request('http://worker.test/internal/widgets/approval-key', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(internalKey === null ? {} : { 'x-internal-api-key': internalKey }),
      },
      body: JSON.stringify(body),
    });
  }

  function envWithPending(permissions: unknown[]) {
    const env = createEnv();
    const getPendingInteractions = vi.fn().mockResolvedValue({ questions: [], permissions });
    env.SANDBOX_SESSION.idFromName.mockReturnValue('control-do-id');
    env.SANDBOX_SESSION.get.mockReturnValue({ getPendingInteractions });
    return { env, getPendingInteractions };
  }

  const body = { userId: 'usr_1', organizationId: 'org_1', kiloSessionId, cloudAgentSessionId };

  beforeEach(() => {
    requireCurrentSessionAccessMock.mockReset();
    requireCurrentSessionAccessMock.mockResolvedValue({ kiloSessionId, organizationId: 'org_1' });
  });

  it.each([null, 'wrong-key'])('rejects internal key %s before any session read', async key => {
    const { env, getPendingInteractions } = envWithPending([{ id: 'per_widget_1' }]);
    const response = await fetchWorker(approvalKeyRequest(body, key), env);

    expect(response.status).toBe(401);
    expect(requireCurrentSessionAccessMock).not.toHaveBeenCalled();
    expect(getPendingInteractions).not.toHaveBeenCalled();
  });

  it.each([{ caller: 'kilo-code-review-worker' }, { caller: 'web' }, {}])(
    'does not treat binding props as the widget service credential: %j',
    async props => {
      const { env, getPendingInteractions } = envWithPending([{ id: 'per_widget_1' }]);
      const response = await worker.fetch(
        approvalKeyRequest(body, null),
        env as unknown as Env,
        { props } as ExecutionContext
      );
      expect(response.status).toBe(401);
      expect(requireCurrentSessionAccessMock).not.toHaveBeenCalled();
      expect(getPendingInteractions).not.toHaveBeenCalled();
    }
  );

  it.each([
    { ...body, organizationId: undefined },
    { ...body, kiloSessionId: 'not-a-kilo-session' },
    { ...body, extra: 'mutation-authority' },
  ])('rejects a malformed body', async invalid => {
    const { env, getPendingInteractions } = envWithPending([{ id: 'per_widget_1' }]);
    const response = await fetchWorker(approvalKeyRequest(invalid), env);

    expect(response.status).toBe(400);
    expect(getPendingInteractions).not.toHaveBeenCalled();
  });

  it('binds the oldest pending permission of an owned control-plane session', async () => {
    const { env, getPendingInteractions } = envWithPending([
      { id: '' },
      {
        id: 'per_widget_1',
        permission: 'bash',
        patterns: ['private/path'],
        metadata: { command: 'rm -rf build' },
      },
      { id: 'per_widget_2' },
    ]);
    const response = await fetchWorker(approvalKeyRequest(body), env);

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ approvalKey: KEY_PER_WIDGET_1, command: 'rm -rf build' });
    expect(text).not.toContain('per_widget');
    expect(text).not.toContain('private/path');
    expect(requireCurrentSessionAccessMock).toHaveBeenCalledWith({
      env,
      kiloUserId: 'usr_1',
      cloudAgentSessionId,
      expectedOrganizationId: 'org_1',
      expectedKiloSessionId: kiloSessionId,
    });
    expect(env.SANDBOX_SESSION.idFromName).toHaveBeenCalledWith(`usr_1:${cloudAgentSessionId}`);
    expect(getPendingInteractions).toHaveBeenCalledTimes(1);
  });

  it('produces a different key for a different permission id', async () => {
    const { env } = envWithPending([{ id: 'per_widget_2' }]);
    const response = await fetchWorker(approvalKeyRequest(body), env);

    await expect(response.json()).resolves.toEqual({
      approvalKey: KEY_PER_WIDGET_2,
      command: null,
    });
    expect(KEY_PER_WIDGET_2).not.toBe(KEY_PER_WIDGET_1);
  });

  it('returns a null key and command when nothing is pending', async () => {
    const { env } = envWithPending([]);
    const response = await fetchWorker(approvalKeyRequest(body), env);

    await expect(response.json()).resolves.toEqual({ approvalKey: null, command: null });
  });

  it('returns a null command when the permission carries none', async () => {
    const { env } = envWithPending([{ id: 'per_widget_1', metadata: { command: 42 } }]);
    const response = await fetchWorker(approvalKeyRequest(body), env);

    await expect(response.json()).resolves.toEqual({
      approvalKey: KEY_PER_WIDGET_1,
      command: null,
    });
  });

  it('trims the command to the session card limit', async () => {
    const { env } = envWithPending([
      { id: 'per_widget_1', metadata: { command: `${'a'.repeat(80)}\nsecond line` } },
    ]);
    const response = await fetchWorker(approvalKeyRequest(body), env);

    const parsed = (await response.json()) as { command: string | null };
    expect(parsed.command?.length).toBeLessThanOrEqual(60);
    expect(parsed.command?.endsWith('…')).toBe(true);
  });

  it('refuses a session outside the exact user, organization, and session pairing', async () => {
    requireCurrentSessionAccessMock.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' })
    );
    const { env, getPendingInteractions } = envWithPending([{ id: 'per_widget_1' }]);
    const response = await fetchWorker(approvalKeyRequest({ ...body, organizationId: null }), env);

    expect(response.status).toBe(403);
    expect(requireCurrentSessionAccessMock).toHaveBeenCalledWith(
      expect.objectContaining({ expectedOrganizationId: null })
    );
    expect(getPendingInteractions).not.toHaveBeenCalled();
  });

  it('rejects a retired session ID before reading session state', async () => {
    const { env, getPendingInteractions } = envWithPending([{ id: 'per_widget_1' }]);
    const response = await fetchWorker(
      approvalKeyRequest({
        ...body,
        cloudAgentSessionId: 'agent_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      }),
      env
    );

    expect(response.status).toBe(400);
    expect(requireCurrentSessionAccessMock).not.toHaveBeenCalled();
    expect(getPendingInteractions).not.toHaveBeenCalled();
    expect(env.SANDBOX_SESSION.get).not.toHaveBeenCalled();
  });
});

describe('server /internal/widgets/approval-keys', () => {
  const cloudAgentSessionId = 'workspace_00000000-0000-4000-8000-000000000001';
  const secondCloudAgentSessionId = 'workspace_00000000-0000-4000-8000-000000000002';
  const thirdCloudAgentSessionId = 'workspace_00000000-0000-4000-8000-000000000003';
  const kiloSessionId = 'ses_0123456789abcdefghijklmnop';
  const secondKiloSessionId = 'ses_0123456789abcdefghijklmnoq';
  const body = {
    userId: 'usr_1',
    organizationId: 'org_1',
    sessions: [{ kiloSessionId, cloudAgentSessionId }],
  };
  const approvalKeyFor = (kilo: string, permissionId: string) =>
    createHash('sha256')
      .update(JSON.stringify([kilo, permissionId]))
      .digest('hex');

  async function advanceUntil(predicate: () => boolean): Promise<void> {
    for (let attempt = 0; attempt < 100 && !predicate(); attempt += 1) {
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(predicate()).toBe(true);
  }

  function approvalKeysRequest(body: unknown, internalKey: string | null = 'test-internal-secret') {
    return new Request('http://worker.test/internal/widgets/approval-keys', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(internalKey === null ? {} : { 'x-internal-api-key': internalKey }),
      },
      body: JSON.stringify(body),
    });
  }

  function envWithPendingBySession(pendingBySession: Record<string, unknown[] | Error>) {
    const env = createEnv();
    const calls: string[] = [];
    env.SANDBOX_SESSION.idFromName.mockImplementation((name: string) => name);
    env.SANDBOX_SESSION.get.mockImplementation((id: string) => ({
      getPendingInteractions: vi.fn(async () => {
        calls.push(id);
        const value = pendingBySession[id];
        if (value instanceof Error) throw value;
        return { questions: [], permissions: value ?? [] };
      }),
    }));
    return { env, calls };
  }

  it.each([null, 'wrong-key'])('rejects internal key %s before any access read', async key => {
    const { env, calls } = envWithPendingBySession({});
    const response = await fetchWorker(approvalKeysRequest(body, key), env);

    expect(response.status).toBe(401);
    expect(resolveCurrentSessionsAccessMock).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it.each([
    ['empty sessions', { ...body, sessions: [] }],
    [
      'oversized batch',
      {
        ...body,
        sessions: Array.from({ length: 101 }, () => ({ kiloSessionId, cloudAgentSessionId })),
      },
    ],
    [
      'retired session id',
      {
        ...body,
        sessions: [
          { kiloSessionId, cloudAgentSessionId: 'agent_00000000-0000-4000-8000-000000000004' },
        ],
      },
    ],
    ['missing organization scope', { userId: 'usr_1', sessions: body.sessions }],
    ['extra entry field', { ...body, sessions: [{ ...body.sessions[0]!, extra: true }] }],
  ])('rejects %s', async (_name, invalid) => {
    const { env, calls } = envWithPendingBySession({});
    const response = await fetchWorker(approvalKeysRequest(invalid), env);

    expect(response.status).toBe(400);
    expect(resolveCurrentSessionsAccessMock).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it('resolves every entry in one access read, deduplicates DO reads, and never leaks raw permissions', async () => {
    const longCommand = `${'a'.repeat(80)}\nsecond line`;
    const { env, calls } = envWithPendingBySession({
      [`usr_1:${cloudAgentSessionId}`]: [
        {
          id: 'per_widget_1',
          permission: 'bash',
          patterns: ['private/path'],
          metadata: { command: longCommand },
        },
      ],
      [`usr_1:${secondCloudAgentSessionId}`]: [
        { id: 'per_widget_2', metadata: { command: 'pnpm test' } },
      ],
    });
    resolveCurrentSessionsAccessMock.mockResolvedValue(
      new Map([
        [cloudAgentSessionId, { kiloSessionId, organizationId: 'org_1' }],
        [
          secondCloudAgentSessionId,
          { kiloSessionId: secondKiloSessionId, organizationId: 'org_1' },
        ],
      ])
    );

    const response = await fetchWorker(
      approvalKeysRequest({
        ...body,
        sessions: [
          { kiloSessionId, cloudAgentSessionId },
          { kiloSessionId: secondKiloSessionId, cloudAgentSessionId: secondCloudAgentSessionId },
          { kiloSessionId, cloudAgentSessionId },
        ],
      }),
      env
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const text = await response.text();
    expect(text).not.toContain('per_widget');
    expect(text).not.toContain('private/path');
    const parsed = JSON.parse(text) as {
      approvals: Array<{ approvalKey: string | null; command: string | null }>;
    };
    expect(parsed.approvals).toHaveLength(3);
    expect(parsed.approvals[0]).toEqual({
      approvalKey: approvalKeyFor(kiloSessionId, 'per_widget_1'),
      command: expect.any(String),
    });
    expect(parsed.approvals[0]?.command?.length).toBeLessThanOrEqual(60);
    expect(parsed.approvals[0]?.command?.endsWith('…')).toBe(true);
    expect(parsed.approvals[1]).toEqual({
      approvalKey: approvalKeyFor(secondKiloSessionId, 'per_widget_2'),
      command: 'pnpm test',
    });
    expect(parsed.approvals[2]).toEqual(parsed.approvals[0]);
    expect(resolveCurrentSessionsAccessMock).toHaveBeenCalledTimes(1);
    expect(resolveCurrentSessionsAccessMock).toHaveBeenCalledWith({
      env,
      kiloUserId: 'usr_1',
      cloudAgentSessionIds: [cloudAgentSessionId, secondCloudAgentSessionId],
      expectedOrganizationId: 'org_1',
    });
    expect(calls).toHaveLength(2);
    expect([...calls].sort()).toEqual(
      [`usr_1:${cloudAgentSessionId}`, `usr_1:${secondCloudAgentSessionId}`].sort()
    );
  });

  it('canonicalizes a mixed-case organization scope for the batched access lookup', async () => {
    const { env } = envWithPendingBySession({
      [`usr_1:${cloudAgentSessionId}`]: [{ id: 'per_widget_1' }],
    });
    resolveCurrentSessionsAccessMock.mockResolvedValue(
      new Map([[cloudAgentSessionId, { kiloSessionId, organizationId: 'org_1' }]])
    );

    const response = await fetchWorker(
      approvalKeysRequest({ ...body, organizationId: 'ORG_1' }),
      env
    );

    expect(response.status).toBe(200);
    expect(resolveCurrentSessionsAccessMock).toHaveBeenCalledWith({
      env,
      kiloUserId: 'usr_1',
      cloudAgentSessionIds: [cloudAgentSessionId],
      expectedOrganizationId: 'org_1',
    });
    await expect(response.json()).resolves.toEqual({
      approvals: [{ approvalKey: approvalKeyFor(kiloSessionId, 'per_widget_1'), command: null }],
    });
  });

  it('reads Session DOs with bounded concurrency', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const sessionCount = WIDGET_APPROVAL_KEY_BATCH_CONCURRENCY + 2;
      const kiloSessionIdFor = (index: number) =>
        `ses_000000000000${String(index + 1).padStart(14, '0')}`;
      const sessionIds = Array.from(
        { length: sessionCount },
        (_, index) => `workspace_00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`
      );
      const held = Array.from({ length: WIDGET_APPROVAL_KEY_BATCH_CONCURRENCY }, () =>
        Promise.withResolvers<{ questions: unknown[]; permissions: unknown[] }>()
      );
      const getPendingInteractions = vi.fn();
      for (const deferred of held) getPendingInteractions.mockReturnValueOnce(deferred.promise);
      getPendingInteractions.mockResolvedValue({ questions: [], permissions: [] });
      const env = createEnv();
      env.SANDBOX_SESSION.idFromName.mockImplementation((name: string) => name);
      env.SANDBOX_SESSION.get.mockReturnValue({ getPendingInteractions });
      resolveCurrentSessionsAccessMock.mockResolvedValue(
        new Map(
          sessionIds.map((cloudAgentSessionId, index) => [
            cloudAgentSessionId,
            { kiloSessionId: kiloSessionIdFor(index), organizationId: 'org_1' },
          ])
        )
      );

      const responsePromise = Promise.resolve(
        fetchWorker(
          approvalKeysRequest({
            ...body,
            sessions: sessionIds.map((cloudAgentSessionId, index) => ({
              kiloSessionId: kiloSessionIdFor(index),
              cloudAgentSessionId,
            })),
          }),
          env
        )
      );

      // None of the first reads settles until released, so any call beyond the
      // bound would be visible while they are still pending.
      await advanceUntil(
        () => getPendingInteractions.mock.calls.length >= WIDGET_APPROVAL_KEY_BATCH_CONCURRENCY
      );
      expect(getPendingInteractions).toHaveBeenCalledTimes(WIDGET_APPROVAL_KEY_BATCH_CONCURRENCY);
      for (const deferred of held) deferred.resolve({ questions: [], permissions: [] });

      const response = await responsePromise;
      expect(response.status).toBe(200);
      expect(getPendingInteractions).toHaveBeenCalledTimes(sessionCount);
      await expect(response.json()).resolves.toEqual({
        approvals: sessionIds.map(() => ({ approvalKey: null, command: null })),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('refills a freed slot while other Session DO reads are still pending', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const sessionCount = WIDGET_APPROVAL_KEY_BATCH_CONCURRENCY + 1;
      const kiloSessionIdFor = (index: number) =>
        `ses_000000000000${String(index + 1).padStart(14, '0')}`;
      const sessionIds = Array.from(
        { length: sessionCount },
        (_, index) => `workspace_00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`
      );
      const held = Array.from({ length: WIDGET_APPROVAL_KEY_BATCH_CONCURRENCY }, () =>
        Promise.withResolvers<{ questions: unknown[]; permissions: unknown[] }>()
      );
      const getPendingInteractions = vi.fn();
      for (const deferred of held) getPendingInteractions.mockReturnValueOnce(deferred.promise);
      getPendingInteractions.mockResolvedValue({
        questions: [],
        permissions: [{ id: 'per_widget_tail' }],
      });
      const env = createEnv();
      env.SANDBOX_SESSION.idFromName.mockImplementation((name: string) => name);
      env.SANDBOX_SESSION.get.mockReturnValue({ getPendingInteractions });
      resolveCurrentSessionsAccessMock.mockResolvedValue(
        new Map(
          sessionIds.map((cloudAgentSessionId, index) => [
            cloudAgentSessionId,
            { kiloSessionId: kiloSessionIdFor(index), organizationId: 'org_1' },
          ])
        )
      );

      const responsePromise = Promise.resolve(
        fetchWorker(
          approvalKeysRequest({
            ...body,
            sessions: sessionIds.map((cloudAgentSessionId, index) => ({
              kiloSessionId: kiloSessionIdFor(index),
              cloudAgentSessionId,
            })),
          }),
          env
        )
      );

      await advanceUntil(
        () => getPendingInteractions.mock.calls.length >= WIDGET_APPROVAL_KEY_BATCH_CONCURRENCY
      );
      held[0]!.resolve({ questions: [], permissions: [] });
      // Only the freed slot may start the next target; the remaining reads stay pending.
      await advanceUntil(() => getPendingInteractions.mock.calls.length >= sessionCount);
      for (const deferred of held.slice(1)) {
        deferred.resolve({ questions: [], permissions: [] });
      }

      const response = await responsePromise;
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        approvals: [
          ...sessionIds
            .slice(0, WIDGET_APPROVAL_KEY_BATCH_CONCURRENCY)
            .map(() => ({ approvalKey: null, command: null })),
          {
            approvalKey: approvalKeyFor(
              kiloSessionIdFor(WIDGET_APPROVAL_KEY_BATCH_CONCURRENCY),
              'per_widget_tail'
            ),
            command: null,
          },
        ],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops a hung Session DO read while keeping the others', async () => {
    vi.useFakeTimers();
    try {
      const env = createEnv();
      env.SANDBOX_SESSION.idFromName.mockImplementation((name: string) => name);
      env.SANDBOX_SESSION.get.mockImplementation((id: string) => ({
        getPendingInteractions:
          id === `usr_1:${secondCloudAgentSessionId}`
            ? vi.fn(() => new Promise(() => undefined))
            : vi.fn(async () => ({
                questions: [],
                permissions: [{ id: 'per_widget_1' }],
              })),
      }));
      resolveCurrentSessionsAccessMock.mockResolvedValue(
        new Map([
          [cloudAgentSessionId, { kiloSessionId, organizationId: 'org_1' }],
          [
            secondCloudAgentSessionId,
            { kiloSessionId: secondKiloSessionId, organizationId: 'org_1' },
          ],
        ])
      );

      const responsePromise = Promise.resolve(
        fetchWorker(
          approvalKeysRequest({
            ...body,
            sessions: [
              { kiloSessionId, cloudAgentSessionId },
              {
                kiloSessionId: secondKiloSessionId,
                cloudAgentSessionId: secondCloudAgentSessionId,
              },
            ],
          }),
          env
        )
      );
      await vi.advanceTimersByTimeAsync(WIDGET_APPROVAL_KEY_BATCH_BUDGET_MS);
      const response = await responsePromise;

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        approvals: [
          { approvalKey: approvalKeyFor(kiloSessionId, 'per_widget_1'), command: null },
          { approvalKey: null, command: null },
        ],
      });
      expect(loggerWithFieldsMock).toHaveBeenCalledWith({ errorName: 'TimeoutError' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns null fields without reading the DO for unavailable or mispaired sessions', async () => {
    const { env, calls } = envWithPendingBySession({
      [`usr_1:${cloudAgentSessionId}`]: [{ id: 'per_widget_1' }],
    });
    resolveCurrentSessionsAccessMock.mockResolvedValue(
      new Map([[cloudAgentSessionId, { kiloSessionId, organizationId: 'org_1' }]])
    );

    const response = await fetchWorker(
      approvalKeysRequest({
        ...body,
        sessions: [
          { kiloSessionId, cloudAgentSessionId },
          { kiloSessionId: secondKiloSessionId, cloudAgentSessionId },
          { kiloSessionId, cloudAgentSessionId: thirdCloudAgentSessionId },
        ],
      }),
      env
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      approvals: [
        { approvalKey: approvalKeyFor(kiloSessionId, 'per_widget_1'), command: null },
        { approvalKey: null, command: null },
        { approvalKey: null, command: null },
      ],
    });
    expect(calls).toEqual([`usr_1:${cloudAgentSessionId}`]);
  });

  it('isolates one Session DO failure and logs only its error name', async () => {
    const failure = new Error(
      `DO unavailable ${cloudAgentSessionId} per_widget_secret ${secondKiloSessionId}`
    );
    failure.name = 'DurableObjectUnavailable';
    const { env } = envWithPendingBySession({
      [`usr_1:${cloudAgentSessionId}`]: [{ id: 'per_widget_1', metadata: { command: 'one' } }],
      [`usr_1:${secondCloudAgentSessionId}`]: failure,
    });
    resolveCurrentSessionsAccessMock.mockResolvedValue(
      new Map([
        [cloudAgentSessionId, { kiloSessionId, organizationId: 'org_1' }],
        [
          secondCloudAgentSessionId,
          { kiloSessionId: secondKiloSessionId, organizationId: 'org_1' },
        ],
      ])
    );

    const response = await fetchWorker(
      approvalKeysRequest({
        ...body,
        sessions: [
          { kiloSessionId, cloudAgentSessionId },
          { kiloSessionId: secondKiloSessionId, cloudAgentSessionId: secondCloudAgentSessionId },
        ],
      }),
      env
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      approvals: [
        { approvalKey: approvalKeyFor(kiloSessionId, 'per_widget_1'), command: 'one' },
        { approvalKey: null, command: null },
      ],
    });
    expect(loggerWithFieldsMock).toHaveBeenCalledTimes(1);
    expect(loggerWithFieldsMock).toHaveBeenCalledWith({ errorName: 'DurableObjectUnavailable' });
    const logged = JSON.stringify([
      loggerWithFieldsMock.mock.calls,
      loggerWarnMock.mock.calls,
      loggerErrorMock.mock.calls,
      loggerInfoMock.mock.calls,
    ]);
    expect(logged).not.toContain(cloudAgentSessionId);
    expect(logged).not.toContain(secondCloudAgentSessionId);
    expect(logged).not.toContain(kiloSessionId);
    expect(logged).not.toContain(secondKiloSessionId);
    expect(logged).not.toContain('per_widget_secret');
  });

  it('answers 503 when the batched access lookup is temporarily unavailable', async () => {
    const { env, calls } = envWithPendingBySession({});
    resolveCurrentSessionsAccessMock.mockRejectedValue(
      new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Session access is temporarily unavailable',
      })
    );

    const response = await fetchWorker(approvalKeysRequest(body), env);

    expect(response.status).toBe(503);
    await expect(response.text()).resolves.toBe('Session access is temporarily unavailable');
    expect(calls).toEqual([]);
  });
});

describe('server /sandbox-terminal', () => {
  const sessionId = 'workspace_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

  function sessionRows(limit: () => Promise<{ id: string }[]>) {
    getPgDbMock.mockReturnValue({
      select: () => ({ from: () => ({ where: () => ({ limit }) }) }),
    });
  }

  it.each([
    ['an unknown session', async () => [], 401],
    ['a failed session lookup', async () => Promise.reject(new Error('unavailable')), 503],
  ])('never addresses a session for %s', async (_name, limit, status) => {
    const env = createEnv();
    sessionRows(limit);

    const response = await fetchWorker(
      new Request(`http://worker.test/sandbox-terminal/user-1/${sessionId}/pty_123`, {
        headers: { Upgrade: 'websocket', Authorization: 'Bearer producer-capability' },
      }),
      env
    );

    expect(response.status).toBe(status);
    expect(env.SANDBOX_SESSION.idFromName).not.toHaveBeenCalled();
    expect(env.SANDBOX_SESSION.get).not.toHaveBeenCalled();
  });

  it('rejects non-WebSocket requests before resolving the session', async () => {
    const env = createEnv();

    const response = await fetchWorker(
      new Request(`http://worker.test/sandbox-terminal/user-1/${sessionId}/pty_123`, {
        headers: { Authorization: 'Bearer producer-capability' },
      }),
      env
    );

    expect(response.status).toBe(426);
    expect(env.SANDBOX_SESSION.idFromName).not.toHaveBeenCalled();
  });

  it.each([
    'agent_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    'workspace_invalid',
    'workspace_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaax',
  ])('rejects invalid control-plane session identifiers: %s', async invalidSessionId => {
    const env = createEnv();

    const response = await fetchWorker(
      new Request(`http://worker.test/sandbox-terminal/user-1/${invalidSessionId}/pty_123`, {
        headers: { Upgrade: 'websocket', Authorization: 'Bearer producer-capability' },
      }),
      env
    );

    expect(response.status).toBe(400);
    await expect(response.text()).resolves.toBe('Invalid sessionId');
    expect(env.SANDBOX_SESSION.idFromName).not.toHaveBeenCalled();
  });

  it.each(['pty.invalid', 'pty/invalid', 'a'.repeat(129)])(
    'rejects invalid wrapper PTY identifiers: %s',
    async ptyId => {
      const env = createEnv();

      const response = await fetchWorker(
        new Request(
          `http://worker.test/sandbox-terminal/user-1/${sessionId}/${encodeURIComponent(ptyId)}`,
          {
            headers: { Upgrade: 'websocket', Authorization: 'Bearer producer-capability' },
          }
        ),
        env
      );

      expect(response.status).toBe(400);
      await expect(response.text()).resolves.toBe('Invalid ptyId');
      expect(env.SANDBOX_SESSION.idFromName).not.toHaveBeenCalled();
    }
  );

  it.each([
    { name: 'missing', authorization: undefined },
    { name: 'basic', authorization: 'Basic producer-capability' },
    { name: 'empty bearer', authorization: 'Bearer' },
    { name: 'multiple credentials', authorization: 'Bearer first second' },
    { name: 'oversized bearer', authorization: `Bearer ${'a'.repeat(257)}` },
  ])(
    'rejects $name producer credentials before resolving the session',
    async ({ authorization }) => {
      const env = createEnv();
      const headers = new Headers({ Upgrade: 'websocket' });
      if (authorization !== undefined) headers.set('Authorization', authorization);

      const response = await fetchWorker(
        new Request(`http://worker.test/sandbox-terminal/user-1/${sessionId}/pty_123`, { headers }),
        env
      );

      expect(response.status).toBe(401);
      await expect(response.text()).resolves.toBe('Invalid or missing Authorization header');
      expect(env.SANDBOX_SESSION.idFromName).not.toHaveBeenCalled();
    }
  );

  it('routes OAuth owners without double decoding and forwards only wrapper handshake credentials', async () => {
    const ownerId = 'oauth/github:user%2Fteam%25raw%invalid';
    const env = createEnv();
    sessionRows(async () => [{ id: 'ses_12345678901234567890123456' }]);
    const sessionResponse = new Response('wrapper bridged', { status: 200 });
    const sessionFetch = vi.fn().mockResolvedValue(sessionResponse);
    env.SANDBOX_SESSION.idFromName.mockReturnValue('sandbox-session-do-id');
    env.SANDBOX_SESSION.get.mockReturnValue({
      fetch: sessionFetch,
      isRuntimeAuthorizationRecoveryInProgress: vi.fn().mockResolvedValue(false),
    });
    const request = new Request(
      `http://worker.test/sandbox-terminal/${encodeURIComponent(ownerId)}/${sessionId}/pty_123?ticket=browser-secret&ptyId=attacker&role=browser`,
      {
        headers: {
          Upgrade: 'websocket',
          Connection: 'Upgrade',
          'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version': '13',
          'Sec-WebSocket-Protocol': 'private-wrapper-protocol',
          'Sec-WebSocket-Extensions': 'permessage-deflate',
          Authorization: 'Bearer producer-capability',
          Cookie: 'session=browser-secret',
          Origin: 'https://attacker.example.com',
          'X-Terminal-Role': 'browser',
          'X-Internal-Role': 'browser',
          'X-Forwarded-User': 'attacker',
        },
      }
    );

    const response = await fetchWorker(request, env);

    expect(response).toBe(sessionResponse);
    expect(env.SANDBOX_SESSION.idFromName).toHaveBeenCalledWith(`${ownerId}:${sessionId}`);
    expect(requireCurrentSessionAccessMock).not.toHaveBeenCalled();
    expect(sessionFetch).toHaveBeenCalledOnce();

    const forwarded = sessionFetch.mock.calls[0]?.[0] as Request;
    const forwardedUrl = new URL(forwarded.url);
    expect(forwarded).not.toBe(request);
    expect(forwardedUrl.pathname).toBe('/terminal/wrapper');
    expect(forwardedUrl.search).toBe('?ptyId=pty_123');
    expect(forwarded.headers.get('upgrade')).toBe('websocket');
    expect(forwarded.headers.get('connection')).toBe('Upgrade');
    expect(forwarded.headers.get('sec-websocket-key')).toBe('dGhlIHNhbXBsZSBub25jZQ==');
    expect(forwarded.headers.get('sec-websocket-version')).toBe('13');
    expect(forwarded.headers.get('authorization')).toBe('Bearer producer-capability');
    expect(forwarded.headers.get('sec-websocket-protocol')).toBeNull();
    expect(forwarded.headers.get('sec-websocket-extensions')).toBeNull();
    expect(forwarded.headers.get('cookie')).toBeNull();
    expect(forwarded.headers.get('origin')).toBeNull();
    expect(forwarded.headers.get('x-terminal-role')).toBeNull();
    expect(forwarded.headers.get('x-internal-role')).toBeNull();
    expect(forwarded.headers.get('x-forwarded-user')).toBeNull();
  });
});

describe('server control log routes', () => {
  const identity = {
    sandboxId: 'sandbox_test',
    allocationId: 'allocation_test',
    wrapperInstanceId: '0fce125c-54a3-4143-b503-b7775c4d2135',
  };
  const batchId = '5886f962-cc33-43f7-bd94-a31c0ed6c13b';
  const batchPath = `/sandbox-transfer/${identity.sandboxId}/${identity.allocationId}/${identity.wrapperInstanceId}/logs/${batchId}`;
  const batchFor = (records: unknown[]) => ({
    version: 1,
    sequence: 0,
    droppedRecords: 0,
    records,
  });
  const upload = (records: unknown[], put: ReturnType<typeof vi.fn>) =>
    fetchWorker(
      new Request(`http://worker.test${batchPath}`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${mintSandboxTransferGrant(identity, ['logs'], secret).grant}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(batchFor(records)),
      }),
      Object.assign(createEnv(), { R2_BUCKET: { put } })
    );

  it.each([
    ['batch', batchId, 'application/json'],
    ['archive', 'files.tar.gz', 'application/gzip'],
  ])('stores no %s once the sandbox is over its upload rate', async (_name, file, contentType) => {
    const put = vi.fn();
    const limit = vi.fn().mockResolvedValue({ success: false });
    const response = await fetchWorker(
      new Request(`http://worker.test${batchPath.replace(batchId, file)}`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${mintSandboxTransferGrant(identity, ['logs'], secret).grant}`,
          'Content-Type': contentType,
        },
        body: JSON.stringify(batchFor([])),
      }),
      Object.assign(createEnv(), { R2_BUCKET: { put }, CONTROL_LOG_LIMITER: { limit } })
    );

    expect(response.status).toBe(429);
    expect(limit).toHaveBeenCalledExactlyOnceWith({ key: identity.sandboxId });
    expect(put).not.toHaveBeenCalled();
  });

  it('projects only allowlisted board fields on a new write and not on replay', async () => {
    const sessionId = 'workspace_test';
    const outcomes = [
      ['initial_discriminator_aborted', 'failed'],
      ['startup_retry', 'retry_scheduled'],
      ['recovered', 'completed'],
      ['unsupported', 'completed'],
      ['readiness_failed', 'failed'],
      ['retry_failed', 'failed'],
    ];
    const records = outcomes.map(([boardRead, phase]) => ({
      timestamp: 100,
      event: 'control.request',
      fields: {
        phase,
        boardRead,
        elapsedMs: 12,
        sessionId,
        kiloSessionId: 'ses_test',
        statusCode: 400,
        detail: 'synthetic',
      },
    }));
    const batch = [
      ...records,
      {
        timestamp: 100,
        event: 'wrapper.lifecycle',
        fields: { phase: 'ready', boardRead: 'recovered' },
      },
    ];
    const put = vi
      .fn()
      .mockImplementationOnce(async () => {
        expect(loggerWithFieldsMock).not.toHaveBeenCalled();
        return {};
      })
      .mockResolvedValueOnce(null);

    expect((await upload(batch, put)).status).toBe(204);
    expect((await upload(batch, put)).status).toBe(204);
    expect(put.mock.calls).toEqual(
      Array.from({ length: 2 }, () => [
        `logs/control/${identity.sandboxId}/${identity.allocationId}/${identity.wrapperInstanceId}/${batchId}.json`,
        expect.any(String),
        {
          onlyIf: { etagDoesNotMatch: '*' },
          httpMetadata: { contentType: 'application/json' },
          customMetadata: { sequence: '0' },
        },
      ])
    );
    expect(JSON.parse(put.mock.calls[0]?.[1])).toEqual(batchFor(batch));
    expect(loggerWithFieldsMock.mock.calls).toEqual(
      outcomes.map(([boardRead]) => [
        {
          logTag: 'agent_board_startup',
          boardRead,
          elapsedMs: 12,
          sessionId,
          sandboxId: identity.sandboxId,
        },
      ])
    );
    expect(loggerInfoMock.mock.calls).toEqual([
      ['Agent board startup read'],
      ['Agent board startup read'],
    ]);
    expect(loggerWarnMock.mock.calls).toEqual(
      Array.from({ length: 4 }, () => ['Agent board startup read'])
    );
    expect(loggerErrorMock).not.toHaveBeenCalled();
  });

  it('projects quiet drain inventory records with bounded fields only on a new write', async () => {
    const sessionId = 'workspace_test';
    const kiloSessionId = 'ses_test';
    const messageId = 'message_fixture_1';
    const records = [
      {
        timestamp: 100,
        event: 'session.execution',
        fields: {
          phase: 'background_inventory',
          status: 'ok',
          sessionId,
          kiloSessionId,
          messageId,
          attemptId: '11111111-1111-4111-8111-111111111111',
          observation: 'best_effort',
          runningJobs: 2,
          shellJobs: 1,
          subagentJobs: 1,
          sessionsInTree: 2,
          waits: 1,
          atLimit: true,
          detail: 'synthetic',
        },
      },
      {
        timestamp: 100,
        event: 'session.execution',
        fields: {
          phase: 'background_inventory',
          status: 'timeout',
          sessionId,
          kiloSessionId,
          messageId,
        },
      },
      {
        timestamp: 100,
        event: 'session.execution',
        fields: {
          phase: 'background_inventory',
          status: 'error',
          errorKind: 'rejected',
          sessionId,
          kiloSessionId,
          messageId,
        },
      },
      {
        timestamp: 100,
        event: 'session.execution',
        fields: {
          phase: 'background_inventory',
          status: 'unavailable',
          sessionId,
          kiloSessionId,
          messageId,
        },
      },
      {
        timestamp: 100,
        event: 'session.execution',
        fields: { phase: 'session_outcome', status: 'completed', sessionId },
      },
    ];
    const put = vi.fn().mockResolvedValueOnce({}).mockResolvedValueOnce(null);

    expect((await upload(records, put)).status).toBe(204);
    expect((await upload(records, put)).status).toBe(204);
    expect(loggerWithFieldsMock.mock.calls).toEqual([
      [
        {
          logTag: 'quiet_drain_inventory',
          sessionId,
          kiloSessionId,
          messageId,
          status: 'ok',
          attemptId: '11111111-1111-4111-8111-111111111111',
          observation: 'best_effort',
          runningJobs: 2,
          shellJobs: 1,
          subagentJobs: 1,
          sessionsInTree: 2,
          waits: 1,
          atLimit: true,
          sandboxId: identity.sandboxId,
        },
      ],
      [
        {
          logTag: 'quiet_drain_inventory',
          sessionId,
          kiloSessionId,
          messageId,
          status: 'timeout',
          sandboxId: identity.sandboxId,
        },
      ],
      [
        {
          logTag: 'quiet_drain_inventory',
          sessionId,
          kiloSessionId,
          messageId,
          status: 'error',
          errorKind: 'rejected',
          sandboxId: identity.sandboxId,
        },
      ],
      [
        {
          logTag: 'quiet_drain_inventory',
          sessionId,
          kiloSessionId,
          messageId,
          status: 'unavailable',
          sandboxId: identity.sandboxId,
        },
      ],
    ]);
    expect(loggerWarnMock.mock.calls).toEqual(
      Array.from({ length: 4 }, () => ['Quiet drain background inventory'])
    );
    expect(loggerErrorMock).not.toHaveBeenCalled();
  });

  it('rejects inventory records that carry content fields before storage or logging', async () => {
    const put = vi.fn();
    const response = await upload(
      [
        {
          timestamp: 100,
          event: 'session.execution',
          fields: {
            phase: 'background_inventory',
            status: 'ok',
            sessionId: 'workspace_test',
            kiloSessionId: 'ses_test',
            messageId: 'message_fixture_1',
            observation: 'best_effort',
            runningJobs: 1,
            shellJobs: 1,
            subagentJobs: 0,
            sessionsInTree: 1,
            waits: 0,
            atLimit: false,
            command: 'synthetic command',
          },
        },
      ],
      put
    );
    expect(response.status).toBe(400);
    expect(put).not.toHaveBeenCalled();
    expect(loggerWithFieldsMock).not.toHaveBeenCalled();
  });

  it('rejects inventory records whose attemptId is free text', async () => {
    const put = vi.fn();
    const response = await upload(
      [
        {
          timestamp: 100,
          event: 'session.execution',
          fields: {
            phase: 'background_inventory',
            status: 'ok',
            sessionId: 'workspace_test',
            kiloSessionId: 'ses_test',
            messageId: 'message_fixture_1',
            attemptId: 'private attempt text',
            observation: 'best_effort',
            runningJobs: 1,
            shellJobs: 1,
            subagentJobs: 0,
            sessionsInTree: 1,
            waits: 0,
            atLimit: false,
          },
        },
      ],
      put
    );
    expect(response.status).toBe(400);
    expect(put).not.toHaveBeenCalled();
    expect(loggerWithFieldsMock).not.toHaveBeenCalled();
  });

  it('accepts old batches and preserves owned-process projection', async () => {
    const put = vi.fn().mockResolvedValue({});
    expect(
      (
        await upload(
          [
            { timestamp: 100, event: 'control.request', fields: { phase: 'completed' } },
            {
              timestamp: 100,
              event: 'session.task',
              fields: {
                phase: 'failed',
                stage: 'process_cleanup',
                ok: false,
                sessionId: 'workspace_test',
              },
            },
          ],
          put
        )
      ).status
    ).toBe(204);
    expect(put).toHaveBeenCalledOnce();
    expect(loggerWithFieldsMock.mock.calls).toEqual([
      [
        {
          logTag: 'owned_process_unreaped',
          sessionId: 'workspace_test',
          sandboxId: identity.sandboxId,
        },
      ],
    ]);
    expect(loggerErrorMock).toHaveBeenCalledOnce();
    expect(loggerInfoMock).not.toHaveBeenCalled();
    expect(loggerWarnMock).not.toHaveBeenCalled();
  });

  it('projects a preparation failure with its step and subtype', async () => {
    const put = vi.fn().mockResolvedValue({});
    expect(
      (
        await upload(
          [
            { timestamp: 100, event: 'wrapper.lifecycle', fields: { phase: 'starting' } },
            {
              timestamp: 101,
              event: 'wrapper.lifecycle',
              fields: {
                phase: 'prepare_failed',
                preparationStep: 'clone',
                subtype: 'git_authentication_failed',
              },
            },
          ],
          put
        )
      ).status
    ).toBe(204);
    expect(loggerWithFieldsMock.mock.calls).toEqual([
      [
        {
          logTag: 'wrapper_prepare_failed',
          sandboxId: identity.sandboxId,
          preparationStep: 'clone',
          subtype: 'git_authentication_failed',
        },
      ],
    ]);
    expect(loggerWarnMock).toHaveBeenCalledExactlyOnceWith('Wrapper preparation failed');
  });

  it.each([
    {
      outcome: 'recovered',
      kind: 'http',
      status: 500,
      level: 'info',
    },
    {
      outcome: 'cancelled',
      kind: 'network',
      status: undefined,
      level: 'info',
    },
    {
      outcome: 'unresolved',
      kind: 'http',
      status: 500,
      level: 'warn',
    },
    {
      outcome: 'restart_failed',
      kind: 'network',
      status: undefined,
      level: 'warn',
    },
    {
      outcome: 'delivery_failed',
      kind: 'http',
      status: 500,
      level: 'warn',
    },
  ] as const)(
    'projects a catalog recovery outcome with subtype: $outcome',
    async ({ outcome, kind, status, level }) => {
      const put = vi.fn().mockResolvedValue({});
      expect(
        (
          await upload(
            [
              {
                timestamp: 100,
                event: 'wrapper.lifecycle',
                fields: {
                  phase: 'catalog_recovery',
                  catalogRecoveryOutcome: outcome,
                  catalogFailureKind: kind,
                  ...(status === undefined ? {} : { catalogFailureStatus: status }),
                  sessionId: 'workspace_test',
                  kiloSessionId: 'ses_test',
                },
              },
            ],
            put
          )
        ).status
      ).toBe(204);
      expect(loggerWithFieldsMock.mock.calls).toEqual([
        [
          {
            logTag: 'kilo_catalog_recovery',
            catalogRecoveryOutcome: outcome,
            catalogFailureKind: kind,
            ...(status === undefined ? {} : { catalogFailureStatus: status }),
            sessionId: 'workspace_test',
            kiloSessionId: 'ses_test',
            sandboxId: identity.sandboxId,
          },
        ],
      ]);
      const logger = level === 'info' ? loggerInfoMock : loggerWarnMock;
      expect(logger).toHaveBeenCalledExactlyOnceWith('Kilo catalog recovery outcome');
    }
  );

  it.each([
    { phase: 'failed', boardRead: 'unknown' },
    { phase: 'failed', boardRead: 'retry_failed', rawBody: 'synthetic' },
    { phase: 'completed', boardRead: 'recovered', sessionId: 'not validated!' },
  ])('rejects invalid board diagnostics before storage or logging: %j', async fields => {
    const put = vi.fn();
    expect((await upload([{ timestamp: 100, event: 'control.request', fields }], put)).status).toBe(
      400
    );
    expect(put).not.toHaveBeenCalled();
    expect(loggerWithFieldsMock).not.toHaveBeenCalled();
  });

  it('does not project board diagnostics if storage fails and counts one failure', async () => {
    const put = vi.fn().mockRejectedValue(new Error('Storage unavailable'));
    expect(
      (
        await upload(
          [
            {
              timestamp: 100,
              event: 'control.request',
              fields: { phase: 'completed', boardRead: 'recovered' },
            },
          ],
          put
        )
      ).status
    ).toBe(503);
    expect(put).toHaveBeenCalledOnce();
    expect(loggerWithFieldsMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ logTag: 'agent_board_startup' })
    );
    expect(loggerWithFieldsMock).toHaveBeenCalledExactlyOnceWith({
      kind: 'batch',
      bytes: expect.any(Number),
      elapsedMs: expect.any(Number),
      putMs: expect.any(Number),
      clientAborted: false,
      reason: 'unclassified',
    });
    expect(
      loggerErrorMock.mock.calls.filter(([event]) => event === CONTROL_LOG_STORE_FAILED)
    ).toHaveLength(1);
  });

  it('classifies a documented R2 error and does not copy the message', async () => {
    const put = vi
      .fn()
      .mockRejectedValue(
        new Error('put: We encountered an internal error. Please try again. (10001)')
      );
    const body = new Uint8Array([1, 2, 3, 4]);
    const response = await fetchWorker(
      new Request(
        `http://worker.test/sandbox-transfer/${identity.sandboxId}/${identity.allocationId}/${identity.wrapperInstanceId}/logs/files.tar.gz`,
        {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${mintSandboxTransferGrant(identity, ['logs'], secret).grant}`,
            'Content-Type': 'application/gzip',
            'Content-Length': String(body.byteLength),
          },
          body,
        }
      ),
      Object.assign(createEnv(), { R2_BUCKET: { put } })
    );

    expect(response.status).toBe(503);
    expect(put).toHaveBeenCalledOnce();
    expect(loggerWithTagsMock).toHaveBeenCalledWith({ path: 'control-log-upload' });
    expect(loggerWithFieldsMock).toHaveBeenCalledExactlyOnceWith({
      kind: 'archive',
      bytes: body.byteLength,
      elapsedMs: expect.any(Number),
      putMs: expect.any(Number),
      clientAborted: false,
      reason: 'r2_10001',
      errorCode: 10001,
    });
    expect(
      loggerErrorMock.mock.calls.filter(([event]) => event === CONTROL_LOG_STORE_FAILED)
    ).toHaveLength(1);
  });

  it('projects only valid terminal failure fields after first storage', async () => {
    const put = vi
      .fn()
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('unavailable'));
    const env = Object.assign(createEnv(), { R2_BUCKET: { put } });
    const identity = {
      sandboxId: 'sandbox_test',
      allocationId: 'allocation_test',
      wrapperInstanceId: crypto.randomUUID(),
    };
    const batchId = crypto.randomUUID();
    const authorization = `Bearer ${mintSandboxTransferGrant(identity, ['logs'], secret).grant}`;
    const fields = { terminalFailureCode: 'snapshot_failed', statusCode: 503 };
    async function upload(terminalFields: Record<string, unknown>, auth = authorization) {
      return fetchWorker(
        new Request(
          `http://worker.test/sandbox-transfer/${identity.sandboxId}/${identity.allocationId}/${identity.wrapperInstanceId}/logs/${batchId}`,
          {
            method: 'PUT',
            headers: { Authorization: auth, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              version: 1,
              sequence: 0,
              droppedRecords: 0,
              records: [
                { timestamp: 100, event: 'wrapper.lifecycle', fields: { phase: 'starting' } },
                { timestamp: 101, event: 'control.terminal', fields: terminalFields },
              ],
            }),
          }
        ),
        env
      );
    }

    expect((await upload(fields, 'Bearer invalid')).status).toBe(401);
    expect((await upload({ ...fields, sessionId: 'session-1' })).status).toBe(400);
    expect((await upload({ ...fields, terminalFailureCode: 'unknown' })).status).toBe(400);
    expect(put).not.toHaveBeenCalled();
    expect(loggerWarnMock).not.toHaveBeenCalledWith('cloud_agent_terminal_wrapper_failure');
    expect((await upload(fields)).status).toBe(204);
    expect((await upload(fields)).status).toBe(204);
    expect((await upload(fields)).status).toBe(503);
    expect(
      loggerWarnMock.mock.calls.filter(
        ([event]) => event === 'cloud_agent_terminal_wrapper_failure'
      )
    ).toHaveLength(1);
    expect(loggerWithFieldsMock).toHaveBeenCalledWith({
      code: 'snapshot_failed',
      statusCode: 503,
    });
    expect(put).toHaveBeenCalledTimes(3);
  });

  it('accepts a log-only grant without touching sandbox liveness', async () => {
    const env = Object.assign(createEnv(), { R2_BUCKET: { put: vi.fn().mockResolvedValue(null) } });
    const identity = {
      sandboxId: 'sandbox_test',
      allocationId: 'allocation_test',
      wrapperInstanceId: '0fce125c-54a3-4143-b503-b7775c4d2135',
    };
    const response = await fetchWorker(
      new Request(
        `http://worker.test/sandbox-logs/${identity.sandboxId}/${identity.allocationId}/${identity.wrapperInstanceId}/5886f962-cc33-43f7-bd94-a31c0ed6c13b`,
        {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${mintControlLogUploadGrant(identity, secret)}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            version: 1,
            sequence: 0,
            droppedRecords: 0,
            records: [
              { timestamp: 100, event: 'wrapper.lifecycle', fields: { phase: 'starting' } },
            ],
          }),
        }
      ),
      env
    );
    expect(response.status).toBe(204);
    expect(env.R2_BUCKET.put).toHaveBeenCalledOnce();
    expect(env.SANDBOX_CONTROL.getByName).not.toHaveBeenCalled();
    expect(requireCurrentSessionAccessMock).not.toHaveBeenCalled();
  });

  it('accepts a scoped transfer grant and the legacy alias', async () => {
    const identity = {
      sandboxId: 'sandbox_test',
      allocationId: 'allocation_test',
      wrapperInstanceId: '0fce125c-54a3-4143-b503-b7775c4d2135',
    };
    const batchId = '5886f962-cc33-43f7-bd94-a31c0ed6c13b';
    const body = JSON.stringify({
      version: 1,
      sequence: 0,
      droppedRecords: 0,
      records: [{ timestamp: 100, event: 'wrapper.lifecycle', fields: { phase: 'starting' } }],
    });
    for (const [route, authorization] of [
      [
        `/sandbox-transfer/${identity.sandboxId}/${identity.allocationId}/${identity.wrapperInstanceId}/logs/${batchId}`,
        `Bearer ${mintSandboxTransferGrant(identity, ['logs'], secret).grant}`,
      ],
      [
        `/sandbox-logs/${identity.sandboxId}/${identity.allocationId}/${identity.wrapperInstanceId}/${batchId}`,
        `Bearer ${mintSandboxTransferGrant(identity, ['logs', 'workspace_artifacts'], secret).grant}`,
      ],
      [
        `/sandbox-transfer/${identity.sandboxId}/${identity.allocationId}/${identity.wrapperInstanceId}/logs/${batchId}`,
        `Bearer ${mintControlLogUploadGrant(identity, secret)}`,
      ],
    ] as const) {
      const env = Object.assign(createEnv(), {
        R2_BUCKET: { put: vi.fn().mockResolvedValue(null) },
      });
      const response = await fetchWorker(
        new Request(`http://worker.test${route}`, {
          method: 'PUT',
          headers: { Authorization: authorization, 'Content-Type': 'application/json' },
          body,
        }),
        env
      );
      expect(response.status).toBe(204);
      expect(env.SANDBOX_CONTROL.getByName).not.toHaveBeenCalled();
    }
  });

  it('rejects a transfer grant without the logs scope', async () => {
    const env = Object.assign(createEnv(), { R2_BUCKET: { put: vi.fn() } });
    const identity = {
      sandboxId: 'sandbox_test',
      allocationId: 'allocation_test',
      wrapperInstanceId: '0fce125c-54a3-4143-b503-b7775c4d2135',
    };
    const response = await fetchWorker(
      new Request(
        `http://worker.test/sandbox-transfer/${identity.sandboxId}/${identity.allocationId}/${identity.wrapperInstanceId}/logs/5886f962-cc33-43f7-bd94-a31c0ed6c13b`,
        {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${
              mintSandboxTransferGrant(identity, ['workspace_artifacts'], secret).grant
            }`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            version: 1,
            sequence: 0,
            droppedRecords: 0,
            records: [
              { timestamp: 100, event: 'wrapper.lifecycle', fields: { phase: 'starting' } },
            ],
          }),
        }
      ),
      env
    );
    expect(response.status).toBe(403);
    expect(env.R2_BUCKET.put).not.toHaveBeenCalled();
  });

  it('does not expose log archives over HTTP', async () => {
    const env = createEnv();
    for (const path of [
      '/internal/sandbox-logs/sandbox_test',
      '/internal/sandbox-logs/sandbox_test/allocation_test/0fce125c-54a3-4143-b503-b7775c4d2135/5886f962-cc33-43f7-bd94-a31c0ed6c13b',
    ]) {
      const response = await fetchWorker(
        new Request(`http://worker.test${path}`, {
          headers: { 'x-internal-api-key': 'test-internal-secret' },
        }),
        env
      );
      expect(response.status).toBe(404);
    }
    expect(env.SANDBOX_CONTROL.getByName).not.toHaveBeenCalled();
  });
});

describe('server /sandbox-control', () => {
  it.each([
    undefined,
    '',
    'Basic secret',
    'Bearer',
    'Bearer one two',
    `Bearer ${'x'.repeat(4097)}`,
  ])(
    'rejects missing or malformed authorization before resolving a stub (case %#)',
    async authorization => {
      const env = createEnv();
      const headers = new Headers({ Upgrade: 'websocket' });
      if (authorization !== undefined) headers.set('Authorization', authorization);
      env.SANDBOX_CONTROL.getByName.mockReturnValue({
        fetch: vi.fn().mockResolvedValue(new Response()),
      });
      const response = await fetchWorker(
        new Request('http://worker.test/sandbox-control/sbx_test', { headers }),
        env
      );
      expect(env.SANDBOX_CONTROL.getByName).not.toHaveBeenCalled();
      expect(response.status).toBe(401);
    }
  );

  it('rejects non-websocket requests', async () => {
    const env = createEnv();
    const response = await fetchWorker(
      new Request('http://worker.test/sandbox-control/sbx_test'),
      env
    );
    expect(response.status).toBe(426);
    expect(env.SANDBOX_CONTROL.getByName).not.toHaveBeenCalled();
  });

  it('rejects an invalid sandboxId before looking up the Durable Object', async () => {
    const env = createEnv();
    const response = await fetchWorker(
      new Request('http://worker.test/sandbox-control/not%20valid', {
        headers: { Upgrade: 'websocket' },
      }),
      env
    );
    expect(response.status).toBe(400);
    expect(env.SANDBOX_CONTROL.getByName).not.toHaveBeenCalled();
  });

  it('forwards the upgrade to SANDBOX_CONTROL keyed by sandboxId', async () => {
    const env = createEnv();
    const stubResponse = { status: 101 } as Response;
    const fetch = vi.fn().mockResolvedValue(stubResponse);
    env.SANDBOX_CONTROL.getByName.mockReturnValue({ fetch });

    const request = new Request('http://worker.test/sandbox-control/sbx_test', {
      headers: {
        Upgrade: 'websocket',
        Authorization: `Bearer ${mintSandboxLaunchCredential(
          {
            sandboxId: 'sbx_test',
            allocationId: crypto.randomUUID(),
            credential: 'a'.repeat(64),
          },
          secret
        )}`,
      },
    });
    const response = await fetchWorker(request, env);

    expect(env.SANDBOX_CONTROL.getByName).toHaveBeenCalledWith('sbx_test');
    expect(fetch).toHaveBeenCalledOnce();
    expect(response).toBe(stubResponse);
  });
});

describe('server preview host dispatch', () => {
  const PREVIEW_SESSION_ID = 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const LABEL = previewLabel(PREVIEW_SESSION_ID, 5173) as string;
  const HOST = `${LABEL}.preview.test`;

  function previewEnv(suffix?: string): MockEnv {
    const env = createEnv();
    if (suffix !== undefined) (env as Record<string, unknown>).PREVIEW_HOST_SUFFIX = suffix;
    return env;
  }

  it('routes a preview hostname away from /health, /trpc and /terminal', async () => {
    const env = previewEnv('preview.test');
    for (const path of ['/health', '/trpc/anything', '/terminal']) {
      const response = await fetchWorker(new Request(`https://${HOST}${path}`), env);
      expect(response.status).toBe(401);
    }
  });

  it('serves a preview-host /terminal WebSocket upgrade from the preview path', async () => {
    const env = previewEnv('preview.test');
    const response = await fetchWorker(
      new Request(`https://${HOST}/terminal`, {
        headers: { Upgrade: 'websocket', Connection: 'Upgrade' },
      }),
      env
    );
    expect(response.status).toBe(403);
    await expect(response.text()).resolves.toBe('Cross-origin preview request rejected');
  });

  it('serves a preview-host /stream request from the preview path', async () => {
    const env = previewEnv('preview.test');
    const response = await fetchWorker(
      new Request(`https://${HOST}/stream?cloudAgentSessionId=${PREVIEW_SESSION_ID}`),
      env
    );
    expect(response.status).toBe(401);
    await expect(response.text()).resolves.toBe(PREVIEW_SESSION_MISSING_TEXT);
  });

  it('serves a preview-host tunnel path from the preview route, never from tunnel admission', async () => {
    const env = previewEnv('preview.test');
    const path = `https://${HOST}/sandbox-preview-tunnel/sbx_test`;
    const upgrade = await fetchWorker(
      new Request(path, {
        headers: { Upgrade: 'websocket', Connection: 'Upgrade', Authorization: 'Bearer x' },
      }),
      env
    );
    expect(upgrade.status).toBe(403);
    await expect(upgrade.text()).resolves.toBe('Cross-origin preview request rejected');
    const plain = await fetchWorker(new Request(path), env);
    expect(plain.status).toBe(401);
    await expect(plain.text()).resolves.toBe(PREVIEW_SESSION_MISSING_TEXT);
    expect(env.SANDBOX_CONTROL.getByName).not.toHaveBeenCalled();
  });

  it('serves the preview reserved path from the preview route', async () => {
    const env = previewEnv('preview.test');
    const response = await fetchWorker(new Request(`https://${HOST}/.kilo-preview/other`), env);
    expect(response.status).toBe(404);
  });

  it('keeps the worker host on its own handlers', async () => {
    const env = previewEnv('preview.test');
    const response = await fetchWorker(new Request('http://worker.test/health'), env);
    expect(response.status).toBe(200);
  });

  it('matches nothing when the preview suffix is unset', async () => {
    const env = previewEnv();
    const response = await fetchWorker(new Request(`http://${HOST}/health`), env);
    expect(response.status).toBe(200);
  });

  it('serves the open hop on the worker host and proxies the same path on a preview host', async () => {
    const env = previewEnv('preview.test');
    const workerHost = await fetchWorker(new Request('http://worker.test/preview/open'), env);
    expect(workerHost.status).toBe(401);
    expect(workerHost.headers.get('cache-control')).toBe('no-store');

    const previewHost = await fetchWorker(new Request(`https://${HOST}/preview/open`), env);
    expect(previewHost.status).toBe(401);
    expect(previewHost.headers.get('cache-control')).toBeNull();
  });
});

describe('server code-review billing status', () => {
  const path = 'http://worker.test/internal/code-review/billing/user/oauth%2Fprovider%2Fuser';

  it('requires internal authentication', async () => {
    expect((await fetchWorker(new Request(path), createEnv())).status).toBe(401);
  });

  it.each([
    {
      policy: 'charged',
      admitted: true,
      expected: { enabled: true, policy: 'charged', admitted: true, placement: 'dedicated' },
    },
    {
      policy: 'exempt',
      admitted: true,
      expected: { enabled: false, policy: 'exempt', admitted: true, placement: 'dedicated' },
    },
    {
      policy: 'shadow',
      admitted: false,
      expected: { enabled: false, policy: 'shadow', admitted: false, placement: 'dedicated' },
    },
  ])('uses the meter policy decision: %j', async admission => {
    const env = createEnv();
    const getBillingPolicy = vi
      .fn()
      .mockResolvedValue({ policy: admission.policy, admitted: admission.admitted });
    env.CONTAINER_USAGE_METER = { getBillingPolicy };
    const response = await fetchWorker(
      new Request(path, {
        headers: { 'x-internal-api-key': 'test-internal-secret' },
      }),
      env
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual(admission.expected);
    expect(getBillingPolicy).toHaveBeenCalledWith({
      service: 'cloud-agent-next-sandbox-containers-code-review',
      subject: { type: 'user', id: 'oauth/provider/user' },
    });
  });

  it('rejects invalid owner types', async () => {
    const response = await fetchWorker(
      new Request(path.replace('/user/', '/bot/'), {
        headers: { 'x-internal-api-key': 'test-internal-secret' },
      }),
      createEnv()
    );
    expect(response.status).toBe(400);
  });

  it('rejects an unknown allocation query', async () => {
    const response = await fetchWorker(
      new Request(`${path}?allocation=unknown-size`, {
        headers: { 'x-internal-api-key': 'test-internal-secret' },
      }),
      createEnv()
    );
    expect(response.status).toBe(400);
  });

  it('reports eligible BYOC placement without consulting the container policy', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    const env = createEnv();
    const getBillingPolicy = vi.fn();
    Object.assign(env, {
      BYOC_AWS_IDS: 'org:*',
      CONTAINER_USAGE_METER: { getBillingPolicy },
    });
    fetchAwsByocConnectionMock.mockResolvedValue({
      organizationId,
      credentialId: '22222222-2222-4222-8222-222222222222',
      setupStatus: 'ready',
      credentialsEncrypted: {},
    });
    const response = await fetchWorker(
      new Request(
        `http://worker.test/internal/code-review/billing/org/${organizationId}?allocation=aws-ec2-8g`,
        { headers: { 'x-internal-api-key': 'test-internal-secret' } }
      ),
      env
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      enabled: false,
      policy: 'exempt',
      admitted: true,
      placement: 'byoc',
    });
    expect(getBillingPolicy).not.toHaveBeenCalled();
  });

  it('reports the dedicated container policy when a saved BYOC allocation falls back', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    const env = createEnv();
    const getBillingPolicy = vi.fn().mockResolvedValue({ policy: 'charged', admitted: true });
    Object.assign(env, {
      BYOC_AWS_IDS: 'org:*',
      CONTAINER_USAGE_METER: { getBillingPolicy },
    });
    fetchAwsByocConnectionMock.mockRejectedValue(new Error('not ready'));
    const response = await fetchWorker(
      new Request(
        `http://worker.test/internal/code-review/billing/org/${organizationId}?allocation=aws-ec2-8g`,
        { headers: { 'x-internal-api-key': 'test-internal-secret' } }
      ),
      env
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      enabled: true,
      policy: 'charged',
      admitted: true,
      placement: 'dedicated',
    });
    expect(getBillingPolicy).toHaveBeenCalledWith({
      service: 'cloud-agent-next-sandbox-containers-code-review',
      subject: { type: 'org', id: organizationId },
    });
    expect(getBillingPolicy).toHaveBeenCalledTimes(1);
  });
});

describe('server containers billing status', () => {
  const path =
    'http://worker.test/internal/containers/billing/user/oauth%2Fprovider%2Fuser/standard-4';
  const headers = { 'x-internal-api-key': 'test-internal-secret' };

  it('requires internal authentication', async () => {
    expect((await fetchWorker(new Request(path), createEnv())).status).toBe(401);
  });

  it.each([
    {
      policy: 'charged',
      admitted: true,
      expected: { billingMode: 'paid', policy: 'charged', admitted: true },
    },
    {
      policy: 'exempt',
      admitted: true,
      expected: { billingMode: 'shadow', policy: 'exempt', admitted: true },
    },
    {
      policy: 'shadow',
      admitted: false,
      expected: { billingMode: 'shadow', policy: 'shadow', admitted: false },
    },
  ])('reports the meter policy decision for the instance service: %j', async admission => {
    const env = createEnv();
    const getBillingPolicy = vi
      .fn()
      .mockResolvedValue({ policy: admission.policy, admitted: admission.admitted });
    env.CONTAINER_USAGE_METER = { getBillingPolicy };
    const response = await fetchWorker(new Request(path, { headers }), env);
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual(admission.expected);
    expect(getBillingPolicy).toHaveBeenCalledWith({
      service: 'cloud-agent-next-sandbox-containers-standard4',
      subject: { type: 'user', id: 'oauth/provider/user' },
    });
  });

  it.each([
    ['owner type', path.replace('/user/', '/bot/')],
    ['instance size', path.replace('/standard-4', '/standard-9')],
  ])('rejects an invalid %s', async (_field, url) => {
    const env = createEnv();
    const getBillingPolicy = vi.fn();
    env.CONTAINER_USAGE_METER = { getBillingPolicy };
    expect((await fetchWorker(new Request(url, { headers }), env)).status).toBe(400);
    expect(getBillingPolicy).not.toHaveBeenCalled();
  });
});

describe('server workspace artifact transfer routes', () => {
  beforeAll(() => {
    vi.stubGlobal('FixedLengthStream', FixedLengthStreamStub);
  });
  afterAll(() => {
    vi.unstubAllGlobals();
  });
  const identity = {
    sandboxId: 'sandbox_test',
    allocationId: 'allocation_test',
    wrapperInstanceId: '0fce125c-54a3-4143-b503-b7775c4d2135',
  };
  const authorization = `Bearer ${mintSandboxTransferGrant(identity, ['workspace_artifacts'], secret).grant}`;
  const contentHash = 'a'.repeat(64);
  const url = (path: string) =>
    `http://worker.test/sandbox-transfer/${identity.sandboxId}/${identity.allocationId}/${identity.wrapperInstanceId}/artifacts/objects?${path}`;

  function artifactEnv() {
    return Object.assign(createEnv(), {
      WORKSPACE_ARTIFACTS_BUCKET: {
        put: vi.fn().mockResolvedValue({ size: 4 }),
        delete: vi.fn().mockResolvedValue(undefined),
      },
    });
  }

  it('stores and commits an artifact upload', async () => {
    const env = artifactEnv();
    const reserve = vi.fn().mockResolvedValue({ status: 'ok', objectKey: 'sandbox_test/object' });
    const commit = vi.fn().mockResolvedValue({ status: 'committed', revision: 1 });
    env.SANDBOX_CONTROL.getByName.mockReturnValue({
      reserveWorkspaceArtifactUpload: reserve,
      commitWorkspaceArtifact: commit,
    });

    const response = await fetchWorker(
      new Request(url('path=reports%2Freport.txt'), {
        method: 'PUT',
        headers: {
          Authorization: authorization,
          'Content-Type': 'text/plain',
          'Content-Length': '4',
          'X-Content-SHA256': contentHash,
        },
        body: 'test',
      }),
      env
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ status: 'committed', revision: 1 });
    expect(env.SANDBOX_CONTROL.getByName).toHaveBeenCalledWith('sandbox_test');
    expect(env.WORKSPACE_ARTIFACTS_BUCKET.put).toHaveBeenCalledWith(
      'sandbox_test/object',
      expect.anything(),
      expect.objectContaining({
        onlyIf: { etagDoesNotMatch: '*' },
        customMetadata: { sandboxId: identity.sandboxId, sha256: contentHash },
      })
    );
    expect(reserve).toHaveBeenCalledWith(identity, {
      relativePath: 'reports/report.txt',
      sizeBytes: 4,
      contentHash,
    });
    expect(commit).toHaveBeenCalledWith(identity, {
      relativePath: 'reports/report.txt',
      objectKey: 'sandbox_test/object',
      contentHash,
      sizeBytes: 4,
      contentType: 'text/plain',
    });
    expect(env.WORKSPACE_ARTIFACTS_BUCKET.delete).not.toHaveBeenCalled();
  });

  it('short-circuits an unchanged upload without streaming or committing', async () => {
    const env = artifactEnv();
    const reserve = vi.fn().mockResolvedValue({ status: 'unchanged', revision: 3 });
    const commit = vi.fn();
    env.SANDBOX_CONTROL.getByName.mockReturnValue({
      reserveWorkspaceArtifactUpload: reserve,
      commitWorkspaceArtifact: commit,
    });

    const response = await fetchWorker(
      new Request(url('path=reports%2Freport.txt'), {
        method: 'PUT',
        headers: {
          Authorization: authorization,
          'Content-Type': 'text/plain',
          'Content-Length': '4',
          'X-Content-SHA256': contentHash,
        },
        body: 'test',
      }),
      env
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ status: 'unchanged', revision: 3 });
    expect(reserve).toHaveBeenCalledWith(identity, {
      relativePath: 'reports/report.txt',
      sizeBytes: 4,
      contentHash,
    });
    expect(env.WORKSPACE_ARTIFACTS_BUCKET.put).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    expect(env.WORKSPACE_ARTIFACTS_BUCKET.delete).not.toHaveBeenCalled();
  });

  it('rejects a stale wrapper, quota, and a bad content hash', async () => {
    for (const [reserved, expected] of [
      [{ status: 'stale' }, 409],
      [{ status: 'not_connected' }, 503],
      [{ status: 'quota_exceeded' }, 413],
      [{ status: 'invalid_path' }, 400],
    ] as const) {
      const env = artifactEnv();
      env.SANDBOX_CONTROL.getByName.mockReturnValue({
        reserveWorkspaceArtifactUpload: vi.fn().mockResolvedValue(reserved),
      });
      const response = await fetchWorker(
        new Request(url('path=report.txt'), {
          method: 'PUT',
          headers: {
            Authorization: authorization,
            'Content-Length': '4',
            'X-Content-SHA256': contentHash,
          },
          body: 'test',
        }),
        env
      );
      expect(response.status).toBe(expected);
      expect(env.WORKSPACE_ARTIFACTS_BUCKET.put).not.toHaveBeenCalled();
    }

    const mismatchEnv = artifactEnv();
    const commit = vi.fn();
    const release = vi.fn().mockResolvedValue(undefined);
    (mismatchEnv.WORKSPACE_ARTIFACTS_BUCKET.put as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('The SHA-256 checksum did not match')
    );
    mismatchEnv.SANDBOX_CONTROL.getByName.mockReturnValue({
      reserveWorkspaceArtifactUpload: vi
        .fn()
        .mockResolvedValue({ status: 'ok', objectKey: 'sandbox_test/object' }),
      commitWorkspaceArtifact: commit,
      releaseWorkspaceArtifactReservation: release,
    });
    const mismatch = await fetchWorker(
      new Request(url('path=report.txt'), {
        method: 'PUT',
        headers: {
          Authorization: authorization,
          'Content-Length': '4',
          'X-Content-SHA256': contentHash,
        },
        body: 'test',
      }),
      mismatchEnv
    );
    expect(mismatch.status).toBe(422);
    expect(commit).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledWith(expect.anything(), 'sandbox_test/object');
  });

  it('asks the wrapper to back off while too many uploads are in flight', async () => {
    const env = artifactEnv();
    const commit = vi.fn();
    env.SANDBOX_CONTROL.getByName.mockReturnValue({
      reserveWorkspaceArtifactUpload: vi.fn().mockResolvedValue({ status: 'busy' }),
      commitWorkspaceArtifact: commit,
    });
    const response = await fetchWorker(
      new Request(url('path=report.txt'), {
        method: 'PUT',
        headers: {
          Authorization: authorization,
          'Content-Length': '4',
          'X-Content-SHA256': contentHash,
        },
        body: 'test',
      }),
      env
    );
    expect(response.status).toBe(429);
    expect(env.WORKSPACE_ARTIFACTS_BUCKET.put).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
  });

  it('maps stale and retryable commit failures', async () => {
    for (const [status, expected] of [
      ['stale', 409],
      ['not_connected', 503],
      ['reservation_missing', 503],
      ['reservation_expired', 503],
      ['busy', 429],
      ['quota_exceeded', 413],
      ['invalid_path', 400],
    ] as const) {
      const env = artifactEnv();
      env.SANDBOX_CONTROL.getByName.mockReturnValue({
        reserveWorkspaceArtifactUpload: vi
          .fn()
          .mockResolvedValue({ status: 'ok', objectKey: 'sandbox_test/object' }),
        commitWorkspaceArtifact: vi.fn().mockResolvedValue({ status }),
      });
      const response = await fetchWorker(
        new Request(url('path=report.txt'), {
          method: 'PUT',
          headers: {
            Authorization: authorization,
            'Content-Length': '4',
            'X-Content-SHA256': contentHash,
          },
          body: 'test',
        }),
        env
      );
      expect(response.status).toBe(expected);
      expect(env.WORKSPACE_ARTIFACTS_BUCKET.delete).toHaveBeenCalledWith('sandbox_test/object');
    }
  });

  it('deletes the uploaded object when a commit is unchanged even if R2 delete fails', async () => {
    const env = artifactEnv();
    env.WORKSPACE_ARTIFACTS_BUCKET.delete.mockRejectedValue(new Error('R2 unavailable'));
    env.SANDBOX_CONTROL.getByName.mockReturnValue({
      reserveWorkspaceArtifactUpload: vi
        .fn()
        .mockResolvedValue({ status: 'ok', objectKey: 'sandbox_test/object' }),
      commitWorkspaceArtifact: vi.fn().mockResolvedValue({ status: 'unchanged' }),
    });
    const response = await fetchWorker(
      new Request(url('path=report.txt'), {
        method: 'PUT',
        headers: {
          Authorization: authorization,
          'Content-Length': '4',
          'X-Content-SHA256': contentHash,
        },
        body: 'test',
      }),
      env
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ status: 'unchanged' });
    expect(env.WORKSPACE_ARTIFACTS_BUCKET.delete).toHaveBeenCalledWith('sandbox_test/object');
  });

  it('requires a content length and enforces the per-file limit', async () => {
    const env = artifactEnv();
    const reserve = vi.fn();
    env.SANDBOX_CONTROL.getByName.mockReturnValue({ reserveWorkspaceArtifactUpload: reserve });

    const missingLength = await fetchWorker(
      new Request(url('path=report.txt'), {
        method: 'PUT',
        headers: { Authorization: authorization, 'X-Content-SHA256': contentHash },
      }),
      env
    );
    expect(missingLength.status).toBe(411);

    const tooLarge = await fetchWorker(
      new Request(url('path=report.txt'), {
        method: 'PUT',
        headers: {
          Authorization: authorization,
          'Content-Length': String(WORKSPACE_ARTIFACT_MAX_FILE_BYTES + 1),
          'X-Content-SHA256': contentHash,
        },
      }),
      env
    );
    expect(tooLarge.status).toBe(413);
    expect(reserve).not.toHaveBeenCalled();
  });

  it('rejects an upload larger than its declared length without committing it', async () => {
    const env = artifactEnv();
    env.WORKSPACE_ARTIFACTS_BUCKET.put.mockImplementation(async (_key, body) => ({
      size: (await new Response(body).arrayBuffer()).byteLength,
    }));
    const commit = vi.fn();
    env.SANDBOX_CONTROL.getByName.mockReturnValue({
      reserveWorkspaceArtifactUpload: vi
        .fn()
        .mockResolvedValue({ status: 'ok', objectKey: 'sandbox_test/object' }),
      commitWorkspaceArtifact: commit,
      releaseWorkspaceArtifactReservation: vi.fn().mockResolvedValue(undefined),
    });

    const response = await fetchWorker(
      new Request(url('path=report.txt'), {
        method: 'PUT',
        headers: {
          Authorization: authorization,
          'Content-Length': '1',
          'X-Content-SHA256': contentHash,
        },
        body: 'test',
      }),
      env
    );

    expect(response.status).toBe(413);
    expect(commit).not.toHaveBeenCalled();
  });

  it('counts a storage write failure with the R2 reason and releases the reservation', async () => {
    const env = artifactEnv();
    env.WORKSPACE_ARTIFACTS_BUCKET.put.mockRejectedValue(
      new Error('put: We encountered an internal error. Please try again. (10001)')
    );
    const commit = vi.fn();
    const release = vi.fn().mockResolvedValue(undefined);
    env.SANDBOX_CONTROL.getByName.mockReturnValue({
      reserveWorkspaceArtifactUpload: vi
        .fn()
        .mockResolvedValue({ status: 'ok', objectKey: 'sandbox_test/object' }),
      commitWorkspaceArtifact: commit,
      releaseWorkspaceArtifactReservation: release,
    });

    const response = await fetchWorker(
      new Request(url('path=report.txt'), {
        method: 'PUT',
        headers: {
          Authorization: authorization,
          'Content-Length': '4',
          'X-Content-SHA256': contentHash,
        },
        body: 'test',
      }),
      env
    );

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: 'Artifact storage unavailable' });
    expect(commit).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledWith(identity, 'sandbox_test/object');
    expect(loggerWithTagsMock).toHaveBeenCalledWith({ path: 'workspace-artifact-upload' });
    expect(loggerWithFieldsMock).toHaveBeenCalledExactlyOnceWith({
      kind: 'artifact',
      bytes: 4,
      elapsedMs: expect.any(Number),
      putMs: expect.any(Number),
      clientAborted: false,
      reason: 'r2_10001',
      errorCode: 10001,
    });
    expect(
      loggerErrorMock.mock.calls.filter(([event]) => event === WORKSPACE_ARTIFACT_STORE_FAILED)
    ).toHaveLength(1);
  });

  it('rejects encoded uploads before reserving storage', async () => {
    const env = artifactEnv();
    const response = await fetchWorker(
      new Request(url('path=report.txt'), {
        method: 'PUT',
        headers: {
          Authorization: authorization,
          'Content-Length': '4',
          'Content-Encoding': 'gzip',
          'X-Content-SHA256': contentHash,
        },
        body: 'test',
      }),
      env
    );

    expect(response.status).toBe(415);
    expect(env.SANDBOX_CONTROL.getByName).not.toHaveBeenCalled();
    expect(env.WORKSPACE_ARTIFACTS_BUCKET.put).not.toHaveBeenCalled();
  });

  it('rejects an invalid path and a log-only grant', async () => {
    const env = artifactEnv();
    env.SANDBOX_CONTROL.getByName.mockReturnValue({ reserveWorkspaceArtifactUpload: vi.fn() });

    const invalidPath = await fetchWorker(
      new Request(url('path=node_modules%2Fsecret.txt'), {
        method: 'PUT',
        headers: {
          Authorization: authorization,
          'Content-Length': '4',
          'X-Content-SHA256': contentHash,
        },
        body: 'test',
      }),
      env
    );
    expect(invalidPath.status).toBe(400);
    expect(env.SANDBOX_CONTROL.getByName).not.toHaveBeenCalled();

    const wrongScope = await fetchWorker(
      new Request(url('path=report.txt'), {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${mintSandboxTransferGrant(identity, ['logs'], secret).grant}`,
          'Content-Length': '4',
          'X-Content-SHA256': contentHash,
        },
        body: 'test',
      }),
      env
    );
    expect(wrongScope.status).toBe(403);
  });

  async function flushArtifactMicrotasks(): Promise<void> {
    for (let index = 0; index < 50; index += 1) await Promise.resolve();
  }

  function stallingArtifactBody(cancel: () => void, onPull: () => void) {
    return new ReadableStream<Uint8Array>(
      {
        pull() {
          onPull();
          return new Promise<void>(() => undefined);
        },
        cancel,
      },
      { highWaterMark: 0 }
    );
  }

  it('bounds a stalled artifact upload, releases its reservation, and ignores a late put', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const env = artifactEnv();
      let resolvePut!: (value: { size: number }) => void;
      env.WORKSPACE_ARTIFACTS_BUCKET.put.mockImplementation(
        () =>
          new Promise<{ size: number }>(resolve => {
            resolvePut = resolve;
          })
      );
      const reserve = vi.fn().mockResolvedValue({ status: 'ok', objectKey: 'sandbox_test/object' });
      const commit = vi.fn();
      const release = vi.fn().mockResolvedValue(undefined);
      env.SANDBOX_CONTROL.getByName.mockReturnValue({
        reserveWorkspaceArtifactUpload: reserve,
        commitWorkspaceArtifact: commit,
        releaseWorkspaceArtifactReservation: release,
      });
      const cancel = vi.fn();
      let notifyPull: () => void = () => {};
      const pullSeen = new Promise<void>(resolve => {
        notifyPull = resolve;
      });
      const request = new Request(url('path=report.txt'), {
        method: 'PUT',
        headers: {
          Authorization: authorization,
          'Content-Length': '4',
          'X-Content-SHA256': contentHash,
        },
        body: stallingArtifactBody(cancel, () => notifyPull()),
        duplex: 'half',
      } as RequestInit & { duplex: 'half' });

      let response: Response | undefined;
      let routeError: unknown;
      void Promise.resolve(fetchWorker(request, env)).then(
        result => {
          response = result;
        },
        (error: unknown) => {
          routeError = error;
        }
      );
      await pullSeen;
      await vi.advanceTimersByTimeAsync(WORKSPACE_ARTIFACT_TRANSFER_TIMEOUT_MS);
      await flushArtifactMicrotasks();

      expect(routeError).toBeUndefined();
      expect(response).toBeDefined();
      const timedOut = response as Response;
      expect(timedOut.status).toBe(408);
      await expect(timedOut.json()).resolves.toEqual({ error: 'Request timeout' });
      expect(cancel).toHaveBeenCalled();
      expect(release).toHaveBeenCalledWith(identity, 'sandbox_test/object');
      expect(commit).not.toHaveBeenCalled();
      expect(env.WORKSPACE_ARTIFACTS_BUCKET.delete).not.toHaveBeenCalled();

      resolvePut({ size: 4 });
      await flushArtifactMicrotasks();
      expect(commit).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects an aborted artifact upload with 499 and releases its reservation', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const env = artifactEnv();
      env.WORKSPACE_ARTIFACTS_BUCKET.put.mockImplementation(
        () => new Promise<never>(() => undefined)
      );
      const reserve = vi.fn().mockResolvedValue({ status: 'ok', objectKey: 'sandbox_test/object' });
      const commit = vi.fn();
      const release = vi.fn().mockResolvedValue(undefined);
      env.SANDBOX_CONTROL.getByName.mockReturnValue({
        reserveWorkspaceArtifactUpload: reserve,
        commitWorkspaceArtifact: commit,
        releaseWorkspaceArtifactReservation: release,
      });
      const controller = new AbortController();
      const cancel = vi.fn();
      let notifyPull: () => void = () => {};
      const pullSeen = new Promise<void>(resolve => {
        notifyPull = resolve;
      });
      const request = new Request(url('path=report.txt'), {
        method: 'PUT',
        headers: {
          Authorization: authorization,
          'Content-Length': '4',
          'X-Content-SHA256': contentHash,
        },
        body: stallingArtifactBody(cancel, () => notifyPull()),
        signal: controller.signal,
        duplex: 'half',
      } as RequestInit & { duplex: 'half' });

      let response: Response | undefined;
      void Promise.resolve(fetchWorker(request, env)).then(result => {
        response = result;
      });
      await pullSeen;
      controller.abort();
      await flushArtifactMicrotasks();

      expect(response).toBeDefined();
      const aborted = response as Response;
      expect(aborted.status).toBe(499);
      await expect(aborted.json()).resolves.toEqual({ error: 'Request aborted' });
      expect(cancel).toHaveBeenCalled();
      expect(release).toHaveBeenCalledWith(identity, 'sandbox_test/object');
      expect(commit).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('deletes an artifact with the expected hash', async () => {
    const env = artifactEnv();
    const remove = vi.fn().mockResolvedValue({ status: 'deleted', revision: 2 });
    env.SANDBOX_CONTROL.getByName.mockReturnValue({ deleteWorkspaceArtifact: remove });

    const response = await fetchWorker(
      new Request(url(`path=report.txt&hash=${contentHash}`), {
        method: 'DELETE',
        headers: { Authorization: authorization },
      }),
      env
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ status: 'deleted', revision: 2 });
    expect(remove).toHaveBeenCalledWith(identity, {
      relativePath: 'report.txt',
      expectedHash: contentHash,
    });

    env.SANDBOX_CONTROL.getByName.mockReturnValue({
      deleteWorkspaceArtifact: vi.fn().mockResolvedValue({ status: 'stale' }),
    });
    const stale = await fetchWorker(
      new Request(url(`path=report.txt&hash=${contentHash}`), {
        method: 'DELETE',
        headers: { Authorization: authorization },
      }),
      env
    );
    expect(stale.status).toBe(409);

    env.SANDBOX_CONTROL.getByName.mockReturnValue({
      deleteWorkspaceArtifact: vi.fn().mockResolvedValue({ status: 'not_connected' }),
    });
    const disconnected = await fetchWorker(
      new Request(url(`path=report.txt&hash=${contentHash}`), {
        method: 'DELETE',
        headers: { Authorization: authorization },
      }),
      env
    );
    expect(disconnected.status).toBe(503);
  });
});
