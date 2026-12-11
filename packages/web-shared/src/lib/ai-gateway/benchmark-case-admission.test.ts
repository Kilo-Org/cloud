import { describe, it, expect, beforeAll, beforeEach, afterEach, jest } from '@jest/globals';
import {
  BENCHMARK_ADMISSION_HEADER,
  BENCHMARK_ASSIGNMENT_HEADER,
  BENCHMARK_GATEWAY_ASSIGNMENT_SCOPE,
  BENCHMARK_PLATFORM_PROJECT_ID,
  BENCHMARK_USAGE_ID_HEADER,
  benchmarkGatewayAssignmentParts,
  benchmarkProjectId,
  type BenchmarkGatewayAssignment,
} from '@kilocode/auto-routing-contracts';
import { deriveCallbackToken } from '@kilocode/worker-utils/callback-token';
import { StsTokenTimeoutError } from '@kilocode/web-shared/lib/sts-service-tokens';
import type { stsServiceTokenWithin } from '@kilocode/web-shared/lib/sts-service-tokens';

const mockFetch = jest.fn<typeof fetch>();
let mockWorkerUrl = 'https://benchmark.internal';
let mockAuth: string | undefined;
const mockReadSecret = jest.fn<() => Promise<string>>();
const mockReadToken = jest.fn<typeof stsServiceTokenWithin>();
const mockWaitUntil = jest.fn();
const PRODUCTION_ORIGIN = 'https://benchmark.example';
const STS_TOKEN = 'case-admit-sts-token';
const PRODUCTION_GATEWAY = {
  KILO_STS_WORKLOAD: 'ai-gateway',
  VERCEL_ENV: 'production',
  VERCEL_TARGET_ENV: 'production',
};
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  AUTO_ROUTING_BENCHMARK_PRODUCTION_ORIGIN: PRODUCTION_ORIGIN,
  get AUTO_ROUTING_BENCHMARK_CASE_INFERENCE_SENDER_AUTH() {
    return mockAuth;
  },
  get AUTO_ROUTING_BENCHMARK_WORKER_URL() {
    return mockWorkerUrl;
  },
}));
jest.mock('@kilocode/web-shared/lib/internal-api-secret', () => ({
  readInternalApiSecret: mockReadSecret,
}));
jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/sts-service-tokens'),
  stsServiceTokenWithin: mockReadToken,
  stsTokenFailure: () => ({ errorName: 'ServiceTokenError' }),
}));
jest.mock('@vercel/functions', () => ({ waitUntil: mockWaitUntil }));

import type * as BenchmarkCaseAdmission from './benchmark-case-admission';

type Admission = typeof BenchmarkCaseAdmission;
let BENCHMARK_ASSIGNMENT_TTL_MS!: Admission['BENCHMARK_ASSIGNMENT_TTL_MS'];
let benchmarkRefusalResponse!: Admission['benchmarkRefusalResponse'];
let requestBenchmarkAdmission!: Admission['requestBenchmarkAdmission'];
let signedModelViolation!: Admission['signedModelViolation'];
let verifyBenchmarkAssignment!: Admission['verifyBenchmarkAssignment'];

// `jest` comes from '@jest/globals', so the mocks above are not hoisted above a static import.
beforeAll(async () => {
  ({
    BENCHMARK_ASSIGNMENT_TTL_MS,
    benchmarkRefusalResponse,
    requestBenchmarkAdmission,
    signedModelViolation,
    verifyBenchmarkAssignment,
  } = await import('./benchmark-case-admission'));
});

const SECRET = 'test-internal-secret';
const ROUTER_ID = '6f1c2f3a-1111-4a2b-8c3d-4e5f60718293';

function assignment(
  overrides: Partial<BenchmarkGatewayAssignment> = {}
): BenchmarkGatewayAssignment {
  return {
    engineIdentity: 'engine-1',
    runId: 'run-1',
    model: 'openai/gpt-4o',
    variant: '',
    caseId: 'case-1',
    repetition: 0,
    generation: 3,
    startedAt: Date.now(),
    api: 'chat/completions',
    modelRequestId: '11111111-1111-4111-8111-111111111111',
    assignmentId: '22222222-2222-4222-8222-222222222222',
    requestId: '33333333-3333-4333-8333-333333333333',
    usageId: '44444444-4444-4444-8444-444444444444',
    payer: { type: 'user', id: 'user-1' },
    actorUserId: 'user-1',
    executorUserId: 'bot-internal-benchmark',
    platformOrganizationId: null,
    projectId: benchmarkProjectId({ scope: 'user', slug: 'my-pool', routerId: ROUTER_ID }),
    ...overrides,
  };
}

async function signedHeaders(value: BenchmarkGatewayAssignment, secret = SECRET): Promise<Headers> {
  const token = await deriveCallbackToken({
    secret,
    scope: BENCHMARK_GATEWAY_ASSIGNMENT_SCOPE,
    resourceParts: benchmarkGatewayAssignmentParts(value),
  });
  return new Headers({
    [BENCHMARK_ASSIGNMENT_HEADER]: Buffer.from(JSON.stringify(value)).toString('base64url'),
    authorization: `Bearer ${token}`,
  });
}

describe('verifyBenchmarkAssignment', () => {
  it('accepts a correctly signed assignment', async () => {
    const value = assignment();
    const result = await verifyBenchmarkAssignment(await signedHeaders(value), SECRET);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.assignment).toEqual(value);
  });

  it('rejects a tampered payer (the signature covers it)', async () => {
    const value = assignment();
    const headers = await signedHeaders(value);
    const tampered = { ...value, payer: { type: 'organization', id: 'org-9' } };
    headers.set(
      BENCHMARK_ASSIGNMENT_HEADER,
      Buffer.from(JSON.stringify(tampered)).toString('base64url')
    );
    const result = await verifyBenchmarkAssignment(headers, SECRET);
    expect(result.ok).toBe(false);
    // A tampered envelope is a credential failure, never a payer refusal.
    if (!result.ok) expect(result.response.status).toBe(401);
  });

  it('reports a bad envelope as a credential error, not a payer refusal', async () => {
    // An unauthenticated or expired envelope proves nothing about the account, so the Worker
    // must not detach or charge it for this.
    const result = await verifyBenchmarkAssignment(new Headers(), SECRET);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(401);
      const body = (await result.response.clone().json()) as {
        error: { code: string; reason: string };
      };
      expect(body.error.code).toBe('benchmark_assignment_invalid');
      expect(body.error.reason).toBe('assignment_invalid');
    }
  });

  it('rejects a wrong secret, a stale token, and a missing header', async () => {
    const value = assignment();
    expect((await verifyBenchmarkAssignment(await signedHeaders(value, 'other'), SECRET)).ok).toBe(
      false
    );
    const stale = assignment({ startedAt: Date.now() - BENCHMARK_ASSIGNMENT_TTL_MS - 1 });
    expect((await verifyBenchmarkAssignment(await signedHeaders(stale), SECRET)).ok).toBe(false);
    expect((await verifyBenchmarkAssignment(new Headers(), SECRET)).ok).toBe(false);
  });

  it('rejects a platform project on a paid assignment and vice versa', async () => {
    // Paid with the platform project id: schema refinement refuses it.
    const badPaid = { ...assignment(), projectId: BENCHMARK_PLATFORM_PROJECT_ID };
    const badHeaders = new Headers({
      [BENCHMARK_ASSIGNMENT_HEADER]: Buffer.from(JSON.stringify(badPaid)).toString('base64url'),
      authorization: 'Bearer whatever',
    });
    expect((await verifyBenchmarkAssignment(badHeaders, SECRET)).ok).toBe(false);

    const platform = assignment({
      payer: null,
      requestId: null,
      projectId: BENCHMARK_PLATFORM_PROJECT_ID,
      platformOrganizationId: '7a1c2f3a-1111-4a2b-8c3d-4e5f60718293',
    });
    expect((await verifyBenchmarkAssignment(await signedHeaders(platform), SECRET)).ok).toBe(true);

    // Platform payer with a user project id is refused.
    const badPlatform = assignment({
      payer: null,
      requestId: null,
      projectId: benchmarkProjectId({ scope: 'user', slug: 'p', routerId: ROUTER_ID }),
      platformOrganizationId: '7a1c2f3a-1111-4a2b-8c3d-4e5f60718293',
    });
    expect((await verifyBenchmarkAssignment(await signedHeaders(badPlatform), SECRET)).ok).toBe(
      false
    );
  });
});

/**
 * The Worker's admit boundary as the gateway meets it: an unauthenticated caller gets 401 and
 * no permit. `permit` counts only the `phase: 'admit'` calls that passed the Bearer check, so
 * tests assert the outcome rather than a header string.
 */
function admitWorker(secret: string) {
  let permits = 0;
  let calls = 0;
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    calls += 1;
    const authorization = new Headers(init?.headers).get('authorization');
    if (authorization !== `Bearer ${secret}`) {
      return new Response(JSON.stringify({ error: { code: 'unauthorized' } }), { status: 401 });
    }
    if (typeof init?.body !== 'string') return new Response('no body', { status: 400 });
    const body = JSON.parse(init.body) as { phase?: string };
    if (body.phase !== 'admit') return new Response('not an admit', { status: 400 });
    permits += 1;
    return new Response(JSON.stringify({ decision: 'admit' }), { status: 200 });
  }) as typeof fetch;
  return { fetch: fetchImpl, permit: () => permits, calls: () => calls };
}

describe('requestBenchmarkAdmission', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    mockWorkerUrl = 'https://benchmark.internal';
    mockAuth = undefined;
    mockReadSecret.mockReset().mockResolvedValue(SECRET);
    mockReadToken.mockReset().mockResolvedValue(STS_TOKEN);
    mockWaitUntil.mockClear();
    jest.replaceProperty(process, 'env', { ...process.env, ...PRODUCTION_GATEWAY });
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it.each([undefined, '', 'legacy'])(
    'keeps the legacy wire request when the switch is %j',
    async auth => {
      mockAuth = auth;
      const value = assignment();
      mockFetch.mockResolvedValue(Response.json({ decision: 'admit' }));
      expect(await requestBenchmarkAdmission(value, { fetchImpl: mockFetch })).toBeNull();
      expect(mockReadSecret).toHaveBeenCalledTimes(1);
      expect(mockReadToken).not.toHaveBeenCalled();
      expect(mockFetch).toHaveBeenCalledWith('https://benchmark.internal/internal/case-admit', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${SECRET}` },
        body: JSON.stringify({ phase: 'admit', assignment: value, usageId: value.usageId }),
        signal: expect.any(AbortSignal),
      });
    }
  );

  it('admits an HMAC-verified assignment with an STS Bearer and no shared secret', async () => {
    mockAuth = 'sts';
    mockWorkerUrl = PRODUCTION_ORIGIN;
    const value = assignment();
    const verified = await verifyBenchmarkAssignment(await signedHeaders(value), SECRET);
    expect(verified).toEqual({ ok: true, assignment: value });
    if (!verified.ok) throw new Error('Expected a verified assignment');

    mockFetch.mockResolvedValue(Response.json({ decision: 'admit' }));
    expect(
      await requestBenchmarkAdmission(verified.assignment, { fetchImpl: mockFetch })
    ).toBeNull();
    expect(mockReadToken).toHaveBeenCalledTimes(1);
    expect(mockReadToken).toHaveBeenCalledWith(
      'production',
      {
        audience: 'auto-routing-benchmark',
        scope: 'auto-routing-benchmark:case-inference',
      },
      { timeoutMs: 2_000 }
    );
    expect(mockReadSecret).not.toHaveBeenCalled();
    expect(mockFetch).toHaveBeenCalledWith(`${PRODUCTION_ORIGIN}/internal/case-admit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${STS_TOKEN}` },
      body: JSON.stringify({ phase: 'admit', assignment: value, usageId: value.usageId }),
      signal: expect.any(AbortSignal),
      redirect: 'error',
    });
  });

  it.each([
    ['unknown switch', 'dual', PRODUCTION_ORIGIN, PRODUCTION_GATEWAY],
    ['different origin', 'sts', 'https://other.example', PRODUCTION_GATEWAY],
    ['plaintext origin', 'sts', 'http://localhost', PRODUCTION_GATEWAY],
    ['web workload', 'sts', PRODUCTION_ORIGIN, { ...PRODUCTION_GATEWAY, KILO_STS_WORKLOAD: 'web' }],
    [
      'staging',
      'sts',
      PRODUCTION_ORIGIN,
      {
        ...PRODUCTION_GATEWAY,
        VERCEL_ENV: 'preview',
        VERCEL_TARGET_ENV: 'staging',
      },
    ],
  ])('refuses %s before reading either credential', async (_name, auth, url, runtime) => {
    mockAuth = auth;
    mockWorkerUrl = url;
    Object.assign(process.env, runtime);
    expect(await requestBenchmarkAdmission(assignment(), { fetchImpl: mockFetch })).toEqual({
      reason: 'admission_unavailable',
      retryable: true,
    });
    expect(mockReadToken).not.toHaveBeenCalled();
    expect(mockReadSecret).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('does not send anything or fall back to legacy on a failed STS mint', async () => {
    mockAuth = 'sts';
    mockWorkerUrl = PRODUCTION_ORIGIN;
    mockReadToken.mockRejectedValue(new Error('STS unavailable'));
    expect(await requestBenchmarkAdmission(assignment(), { fetchImpl: mockFetch })).toEqual({
      reason: 'admission_unavailable',
      retryable: true,
    });
    expect(mockReadToken).toHaveBeenCalledTimes(1);
    expect(mockReadSecret).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('refuses a cold mint that misses the wait bound', async () => {
    mockAuth = 'sts';
    mockWorkerUrl = PRODUCTION_ORIGIN;
    mockReadToken.mockRejectedValue(new StsTokenTimeoutError());
    expect(await requestBenchmarkAdmission(assignment(), { fetchImpl: mockFetch })).toEqual({
      reason: 'admission_unavailable',
      retryable: true,
    });
    expect(mockReadToken).toHaveBeenCalledWith(
      'production',
      {
        audience: 'auto-routing-benchmark',
        scope: 'auto-routing-benchmark:case-inference',
      },
      { timeoutMs: 2_000 }
    );
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockReadSecret).not.toHaveBeenCalled();
  });

  it('sends the configured secret as a Bearer and is admitted by the Worker boundary', async () => {
    const worker = admitWorker(SECRET);
    const refusal = await requestBenchmarkAdmission(assignment(), {
      secret: SECRET,
      fetchImpl: worker.fetch,
      workerUrl: mockWorkerUrl,
    });
    expect(refusal).toBeNull();
    expect(worker.calls()).toBe(1);
    expect(worker.permit()).toBe(1);
  });

  it('never reaches a permit when the callback secret does not match the Worker', async () => {
    const worker = admitWorker(SECRET);
    const refusal = await requestBenchmarkAdmission(assignment(), {
      secret: 'wrong-secret',
      fetchImpl: worker.fetch,
      workerUrl: mockWorkerUrl,
    });
    expect(worker.permit()).toBe(0);
    expect(refusal).toEqual({ reason: 'admission_unavailable', retryable: true });
  });

  it('refuses to send an unauthenticated callback at all', async () => {
    const worker = admitWorker(SECRET);
    const refusal = await requestBenchmarkAdmission(assignment(), {
      secret: '',
      fetchImpl: worker.fetch,
      workerUrl: mockWorkerUrl,
    });
    expect(refusal).toEqual({ reason: 'admission_unavailable', retryable: true });
    expect(worker.calls()).toBe(0);
    expect(worker.permit()).toBe(0);
  });

  it('posts the assignment to the admit path with the Bearer header', async () => {
    mockFetch.mockResolvedValue(
      new Response(JSON.stringify({ decision: 'admit' }), { status: 200 })
    );
    await requestBenchmarkAdmission(assignment(), {
      secret: SECRET,
      fetchImpl: mockFetch,
      workerUrl: mockWorkerUrl,
    });
    const [url, init] = mockFetch.mock.calls[0]!;
    expect(url).toEqual('https://benchmark.internal/internal/case-admit');
    expect((init as RequestInit).headers).toMatchObject({ authorization: `Bearer ${SECRET}` });
    expect((init as RequestInit).headers).not.toHaveProperty('x-internal-api-key');
  });

  it('maps a trusted refusal and keeps its retryable flag', async () => {
    mockFetch.mockResolvedValue(
      new Response(
        JSON.stringify({ decision: 'refuse', reason: 'payer_changed', retryable: true }),
        { status: 200 }
      )
    );
    const refusal = await requestBenchmarkAdmission(assignment(), {
      secret: SECRET,
      fetchImpl: mockFetch,
      workerUrl: mockWorkerUrl,
    });
    expect(refusal).toEqual({ reason: 'payer_changed', retryable: true });
  });

  it('treats an unreachable or malformed callback as admission_unavailable', async () => {
    const options = { secret: SECRET, fetchImpl: mockFetch, workerUrl: mockWorkerUrl };
    mockFetch.mockRejectedValue(new Error('network down'));
    expect(await requestBenchmarkAdmission(assignment(), options)).toEqual({
      reason: 'admission_unavailable',
      retryable: true,
    });

    mockFetch.mockResolvedValue(new Response('not json', { status: 500 }));
    expect(await requestBenchmarkAdmission(assignment(), options)).toEqual({
      reason: 'admission_unavailable',
      retryable: true,
    });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  // '' is what config.server resolves outside production when the URL is unset or production.
  it.each(['', 'http://benchmark.internal', '/relative'])(
    'sends no callback when the configured Worker URL is %j',
    async value => {
      expect(
        await requestBenchmarkAdmission(assignment(), {
          secret: SECRET,
          fetchImpl: mockFetch,
          workerUrl: value,
        })
      ).toEqual({ reason: 'admission_unavailable', retryable: true });
      expect(mockFetch).not.toHaveBeenCalled();
    }
  );

  // The production caller (llm-proxy) passes no workerUrl, so the module's configured URL decides.
  it('posts to the configured Worker URL when no override is given', async () => {
    mockFetch.mockResolvedValue(
      new Response(JSON.stringify({ decision: 'admit' }), { status: 200 })
    );
    expect(
      await requestBenchmarkAdmission(assignment(), { secret: SECRET, fetchImpl: mockFetch })
    ).toBeNull();
    expect(mockFetch.mock.calls[0]?.[0]).toBe('https://benchmark.internal/internal/case-admit');
  });

  it('sends no callback when the configured Worker URL is unconfigured', async () => {
    mockWorkerUrl = '';
    expect(
      await requestBenchmarkAdmission(assignment(), { secret: SECRET, fetchImpl: mockFetch })
    ).toEqual({ reason: 'admission_unavailable', retryable: true });
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('signedModelViolation', () => {
  it('accepts the exact concrete model only', () => {
    const value = assignment();
    expect(signedModelViolation(value, 'openai/gpt-4o')).toBe(false);
    expect(signedModelViolation(value, 'openai/gpt-4o-mini')).toBe(true);
    expect(signedModelViolation(value, 'kilo-auto/balanced')).toBe(true);
    expect(signedModelViolation(value, '~openai/gpt-4o-latest')).toBe(true);
  });
});

describe('refusal header', () => {
  it('marks every refusal as such and never as admitted', () => {
    for (const reason of ['payment_refused', 'payer_changed', 'admission_unavailable'] as const) {
      const response = benchmarkRefusalResponse(reason, true);
      expect(response.headers.get(BENCHMARK_ADMISSION_HEADER)).toBe('refused');
      expect(response.headers.get(BENCHMARK_USAGE_ID_HEADER)).toBeNull();
    }
  });
});
