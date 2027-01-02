import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createSecurityAgentCommand,
  markSecurityAgentCommandQueueAdmissionFailed,
  transitionSecurityAgentCommandWithCurrentState,
} from '@kilocode/db';
import type * as DbModule from '@kilocode/db';
import { getWorkerDb } from '@kilocode/db/client';
import { STS_ISSUERS, STS_SECURITY_AUTO_ANALYSIS_INTERNAL_CALL } from '@kilocode/sts-contracts';
import { TRIAGE_TOOL_NAME } from '@kilocode/worker-utils/security-auto-analysis-policy';
import worker from './index.js';
import {
  getAnalysisActorById,
  getSecurityAgentConfigForOwner,
  getSecurityFindingById,
  prepareActiveAnalysisRestart,
  setFindingPending,
  tryAcquireAnalysisStartLease,
} from './db/queries.js';
import { transitionAnalysisStartLifecycle } from './analysis-start-lifecycle.js';
import { invalidateGatewayCatalogCache } from './gateway-model.js';
import {
  mintPrepareToken,
  serviceClaims,
  signToken,
  testSigner,
  type TestSigner,
} from './sts-token.test-fixture.js';

vi.mock('@kilocode/db', async importOriginal => {
  const {
    isTerminalSecurityAgentCommandTransitionOutcome,
    requireSecurityAgentCommandTransitionOrTerminal,
    SECURITY_COMMAND_FAILURE_RESULT_CODE,
  } = await importOriginal<typeof DbModule>();
  return {
    isTerminalSecurityAgentCommandTransitionOutcome,
    requireSecurityAgentCommandTransitionOrTerminal,
    SECURITY_COMMAND_FAILURE_RESULT_CODE,
    createSecurityAgentCommand: vi.fn(),
    markSecurityAgentCommandQueueAdmissionFailed: vi.fn(),
    transitionSecurityAgentCommandWithCurrentState: vi.fn(),
    markSecurityAgentCommandRetriesExhausted: vi.fn(),
  };
});
vi.mock('@kilocode/db/client', () => ({ getWorkerDb: vi.fn() }));
vi.mock('./db/queries.js', () => ({
  getSecurityFindingById: vi.fn(),
  getSecurityFindingStatusById: vi.fn(),
  getAnalysisActorById: vi.fn(),
  getSecurityAgentConfigForOwner: vi.fn(),
  prepareActiveAnalysisRestart: vi.fn(),
  settlePreparedActiveRestartClaim: vi.fn(async () => undefined),
  transitionManualAnalysisQueueFromStart: vi.fn(async () => undefined),
  tryAcquireAnalysisStartLease: vi.fn(),
  releaseOrphanedStartReservation: vi.fn(async () => undefined),
  ensureManualAnalysisQueueRow: vi.fn(),
  clearSupersededAnalysisStatus: vi.fn(async () => undefined),
  markScheduledAnalysisRegistrationUnconfirmed: vi.fn(),
  setFindingPending: vi.fn(),
}));
vi.mock('./analysis-start-lifecycle.js', () => ({
  transitionAnalysisStartLifecycle: vi.fn(),
}));

const ORIGIN = 'https://example.test';
const ISSUER = STS_ISSUERS.production;
const JWKS_URL = `${ISSUER}/.well-known/jwks.json`;
const { audience, scope } = STS_SECURITY_AUTO_ANALYSIS_INTERNAL_CALL;
const COMMAND_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const FINDING_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ORGANIZATION_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const TRACESTATE = 'rojo=00f067aa0ba902b7,us=1';
const MODEL = 'kilo-auto/balanced';

const finding = {
  id: FINDING_ID,
  platform_integration_id: ORGANIZATION_ID,
  repo_full_name: 'kilo/repo',
  source: 'dependabot',
  source_id: '42',
  created_at: '2026-05-18T08:00:00.000Z',
  status: 'open',
  severity: 'high',
  package_name: 'package-name',
  package_ecosystem: 'npm',
  dependency_scope: 'runtime',
  cve_id: null,
  ghsa_id: null,
  title: 'Finding title',
  description: 'Finding description',
  vulnerable_version_range: '<1.0.0',
  patched_version: '1.0.0',
  manifest_path: 'package.json',
  cwe_ids: null,
  cvss_score: null,
  dependabot_html_url: null,
  first_detected_at: '2026-05-18T08:00:00.000Z',
  fixed_at: null,
  sla_due_at: null,
  raw_data: null,
  analysis_status: 'failed',
  analysis_started_at: null,
  session_id: null,
  cli_session_id: null,
  ignored_reason: null,
  owned_by_organization_id: ORGANIZATION_ID,
  owned_by_user_id: null,
};

type GatewayRequest = { url: string; headers: Headers };

let signer: TestSigner;

beforeAll(async () => {
  signer = await testSigner();
});

async function controlHeaders() {
  const token = await signToken(signer, {
    ...serviceClaims({ issuer: ISSUER, workload: 'web', audience, scope }),
  });
  return { authorization: `Bearer ${token}` };
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === JWKS_URL) return Response.json(signer.jwks);
      return new Response('unexpected', { status: 599 });
    })
  );
  const db = { insert: () => ({ values: async () => undefined }) };
  vi.mocked(getWorkerDb).mockReturnValue(db as never);
  vi.mocked(createSecurityAgentCommand).mockResolvedValue({ id: COMMAND_ID } as never);
  vi.mocked(markSecurityAgentCommandQueueAdmissionFailed).mockResolvedValue(undefined as never);
  vi.mocked(getSecurityFindingById).mockResolvedValue(finding as never);
  vi.mocked(getAnalysisActorById).mockResolvedValue({
    id: 'user-123',
    api_token_pepper: null,
  } as never);
  vi.mocked(getSecurityAgentConfigForOwner).mockResolvedValue({
    analysis_mode: 'deep',
    model_slug: MODEL,
  } as never);
  vi.mocked(prepareActiveAnalysisRestart).mockResolvedValue({
    status: 'ready',
    claimToken: 'manual-restart-claim',
  } as never);
  vi.mocked(tryAcquireAnalysisStartLease).mockResolvedValue(true);
  vi.mocked(setFindingPending).mockResolvedValue('written');
  vi.mocked(transitionAnalysisStartLifecycle).mockResolvedValue({
    transitioned: true,
  } as never);
  const commandRow = {
    id: COMMAND_ID,
    command_type: 'start_analysis',
    origin: 'manual',
    owned_by_organization_id: ORGANIZATION_ID,
    owned_by_user_id: null,
    finding_id: FINDING_ID,
    result_metadata: { actorUserId: 'user-123' },
    status: 'accepted',
  };
  vi.mocked(transitionSecurityAgentCommandWithCurrentState).mockImplementation((async (
    _db: unknown,
    input: { status?: string; resultCode?: string }
  ) => {
    if (input.status === 'running') {
      return { transitioned: true, command: commandRow };
    }
    return {
      transitioned: true,
      command: {
        ...commandRow,
        status: input.status,
        result_code: input.resultCode,
      },
    };
  }) as never);
});

afterEach(() => {
  invalidateGatewayCatalogCache();
  vi.unstubAllGlobals();
});

function triageResponse() {
  return Response.json({
    choices: [
      {
        message: {
          tool_calls: [
            {
              type: 'function',
              function: {
                name: TRIAGE_TOOL_NAME,
                arguments: JSON.stringify({
                  needsSandboxAnalysis: true,
                  needsSandboxReasoning: 'Requires sandbox analysis',
                  suggestedAction: 'analyze_codebase',
                  confidence: 'high',
                }),
              },
            },
          ],
        },
      },
    ],
  });
}

async function runTraceFlow(options: {
  headers?: Record<string, string>;
  oldSessionId?: string;
  initiateStatus?: number;
}) {
  const gatewayRequests: GatewayRequest[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
      if (url === JWKS_URL) return Response.json(signer.jwks);
      gatewayRequests.push({ url, headers });
      if (url === `https://api.example.test/api/openrouter/models`) {
        return Response.json({ data: [{ id: MODEL }] });
      }
      return triageResponse();
    })
  );

  const cloudAgentRequests: Request[] = [];
  const cloudAgentFetch = vi.fn(async (request: Request) => {
    cloudAgentRequests.push(request);
    const pathname = new URL(request.url).pathname;
    if (pathname === '/trpc/getAnalysisCreditAdmission') {
      return Response.json({ result: { data: { outcome: 'admitted' } } });
    }
    if (pathname === '/trpc/interruptSession') {
      return Response.json({ result: { data: {} } });
    }
    if (pathname === '/trpc/prepareSession') {
      return Response.json({
        result: { data: { cloudAgentSessionId: 'agent-session-1', kiloSessionId: 'ses-1' } },
      });
    }
    if (pathname === '/trpc/initiateFromKilocodeSessionV2') {
      if (options.initiateStatus !== undefined && options.initiateStatus !== 200) {
        return new Response('initiate failed', { status: options.initiateStatus });
      }
      return Response.json({ result: { data: { executionId: 'exec-1' } } });
    }
    return new Response('unexpected', { status: 599 });
  });
  vi.mocked(prepareActiveAnalysisRestart).mockResolvedValue({
    status: 'ready',
    claimToken: 'manual-restart-claim',
    ...(options.oldSessionId ? { oldCloudAgentSessionId: options.oldSessionId } : {}),
  } as never);

  const queuedBatches: Array<Array<{ body: unknown }>> = [];
  const env = {
    ENVIRONMENT: 'development',
    INTERNAL_API_SECRET: { get: async () => 'worker-secret' },
    STS_ENVIRONMENT: 'production',
    STS_RESOURCE_ORIGIN: ORIGIN,
    MANUAL_ANALYSIS_COMMAND_ROUTING_ENABLED: 'true',
    HYPERDRIVE: { connectionString: 'postgres://example.test/db' },
    KILOCODE_BACKEND_BASE_URL: 'https://api.example.test',
    SECURITY_ANALYSIS_CALLBACK_WORKER_BASE_URL: 'https://callback.example.test',
    NEXTAUTH_SECRET: { get: async () => 'next-auth-secret' },
    CALLBACK_TOKEN_SECRET: { get: async () => 'callback-token-secret' },
    GIT_TOKEN_SERVICE: {
      getTokenForRepo: async () => ({
        success: true,
        token: 'github-token',
        installationId: 'installation-123',
        accountLogin: 'kilo',
        appType: 'standard',
      }),
    },
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-security-auto-analysis-test-broker-key',
    STS: { mintTokens: vi.fn(mintPrepareToken) },
    CLOUD_AGENT_NEXT: { fetch: cloudAgentFetch },
    MANUAL_ANALYSIS_QUEUE: {
      sendBatch: async (batch: Iterable<{ body: unknown }>) => {
        queuedBatches.push([...batch]);
      },
    },
  } as unknown as CloudflareEnv;

  const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

  const response = await worker.fetch(
    new Request(`${ORIGIN}/internal/manual-analysis-start`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(await controlHeaders()),
        ...(options.headers ?? {}),
      },
      body: JSON.stringify({
        schemaVersion: 1,
        findingId: FINDING_ID,
        owner: { organizationId: ORGANIZATION_ID },
        actorUserId: 'user-123',
        restartActive: true,
      }),
    }),
    env as never
  );
  expect(response.status).toBe(202);

  const queuedBody = queuedBatches[0]?.[0]?.body;
  expect(queuedBody).toBeDefined();
  const ack = vi.fn();
  const retry = vi.fn();
  await worker.queue(
    {
      queue: 'security-manual-analysis-command-queue',
      messages: [{ body: queuedBody, attempts: 1, ack, retry }],
    } as never,
    env as never,
    undefined
  );
  expect(ack).toHaveBeenCalledTimes(1);
  expect(retry).not.toHaveBeenCalled();

  return { queuedBody, cloudAgentRequests, gatewayRequests, info, error };
}

function expectTraceHeaders(request: { headers: Headers }, expected: boolean) {
  expect(request.headers.get('traceparent')).toBe(expected ? TRACEPARENT : null);
  expect(request.headers.get('tracestate')).toBe(expected ? TRACESTATE : null);
}

function completionLog(info: { mock: { calls: unknown[][] } }) {
  return info.mock.calls.find(
    ([message]) => message === 'Manual security analysis command completed'
  )?.[1] as Record<string, unknown> | undefined;
}

describe('manual analysis W3C trace propagation', () => {
  it('propagates valid traceparent and tracestate end to end', async () => {
    const { queuedBody, cloudAgentRequests, gatewayRequests, info } = await runTraceFlow({
      headers: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
    });

    expect(queuedBody).toMatchObject({
      trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
    });
    expect(cloudAgentRequests.map(request => new URL(request.url).pathname).sort()).toEqual(
      [
        '/trpc/getAnalysisCreditAdmission',
        '/trpc/prepareSession',
        '/trpc/initiateFromKilocodeSessionV2',
      ].sort()
    );
    for (const request of cloudAgentRequests) expectTraceHeaders(request, true);

    expect(gatewayRequests.map(request => request.url).sort()).toEqual(
      [
        'https://api.example.test/api/openrouter/models',
        'https://api.example.test/api/openrouter/chat/completions',
      ].sort()
    );
    for (const request of gatewayRequests) expectTraceHeaders(request, true);
    expect(completionLog(info)).toMatchObject({ traceId: TRACE_ID });
  });

  it('forwards trace headers on active restart and failed-start cleanup interrupts', async () => {
    const { cloudAgentRequests, info } = await runTraceFlow({
      headers: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
      oldSessionId: 'agent-old-session',
      initiateStatus: 500,
    });

    const interrupts = cloudAgentRequests.filter(
      request => new URL(request.url).pathname === '/trpc/interruptSession'
    );
    expect(interrupts).toHaveLength(2);
    for (const request of interrupts) expectTraceHeaders(request, true);
    expect(completionLog(info)).toMatchObject({ traceId: TRACE_ID });
  });

  it('drops both trace headers and the queued carrier when traceparent is malformed', async () => {
    const { queuedBody, cloudAgentRequests, gatewayRequests, info } = await runTraceFlow({
      headers: { traceparent: 'bad-traceparent', tracestate: TRACESTATE },
    });

    expect(queuedBody).not.toHaveProperty('trace_context');
    for (const request of cloudAgentRequests) expectTraceHeaders(request, false);
    for (const request of gatewayRequests) expectTraceHeaders(request, false);
    expect(completionLog(info)).not.toHaveProperty('traceId');
  });

  it.each(['k'.repeat(513), '', 'rojo=bad\u0001trace'])(
    'drops an oversized, empty, or non-printable-ASCII tracestate without discarding a valid traceparent',
    async tracestate => {
      const { queuedBody, cloudAgentRequests, gatewayRequests, info } = await runTraceFlow({
        headers: { traceparent: TRACEPARENT, tracestate },
      });

      expect(queuedBody).toMatchObject({
        trace_context: { traceparent: TRACEPARENT },
      });
      expect(
        (queuedBody as { trace_context: Record<string, unknown> }).trace_context
      ).not.toHaveProperty('tracestate');
      for (const request of cloudAgentRequests) {
        expect(request.headers.get('traceparent')).toBe(TRACEPARENT);
        expect(request.headers.get('tracestate')).toBeNull();
      }
      for (const request of gatewayRequests) {
        expect(request.headers.get('traceparent')).toBe(TRACEPARENT);
        expect(request.headers.get('tracestate')).toBeNull();
      }
      expect(completionLog(info)).toMatchObject({ traceId: TRACE_ID });
    }
  );

  it('emits no trace context, trace headers, or traceId for an untraced request', async () => {
    const { queuedBody, cloudAgentRequests, gatewayRequests, info } = await runTraceFlow({});

    expect(queuedBody).not.toHaveProperty('trace_context');
    for (const request of cloudAgentRequests) expectTraceHeaders(request, false);
    for (const request of gatewayRequests) expectTraceHeaders(request, false);
    expect(completionLog(info)).not.toHaveProperty('traceId');
  });

  it('attributes queue failure logs to the trace id without swallowing the error', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const ack = vi.fn();
    const retry = vi.fn();
    const env = {
      HYPERDRIVE: { connectionString: 'postgres://example.test/db' },
    } as unknown as CloudflareEnv;

    await worker.queue(
      {
        queue: 'security-manual-analysis-command-queue',
        messages: [
          {
            body: {
              trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
              commandId: 'invalid',
            },
            attempts: 1,
            ack,
            retry,
          },
        ],
      } as never,
      env as never,
      undefined
    );

    expect(ack).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
    const failure = error.mock.calls.find(
      ([message]) => message === 'Invalid manual security analysis command'
    )?.[1] as Record<string, unknown> | undefined;
    expect(failure).toMatchObject({ traceId: TRACE_ID });
    expect(failure).toHaveProperty('errors');
  });
});
