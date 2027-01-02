import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BENCHMARK_ADMISSION_HEADERS,
  BENCHMARK_CASE_INFERENCE_PATH,
  BENCHMARK_CASE_INFERENCE_STS_PATH,
  BENCHMARK_MODEL_REQUEST_ID_HEADER,
  type BenchmarkCaseInvocation,
} from '@kilocode/auto-routing-contracts';
import type * as UtsContracts from '@kilocode/uts-contracts';
import { KILO_GATEWAY_AUDIENCE, resourceOriginOf } from '@kilocode/uts-contracts';
import { openPaidDatabase } from '../test/paid-benchmark-d1';
import { BENCHMARK_CASE_HEADER, issueCaseInferenceCapability } from './case-inference-capability';
import {
  BENCHMARK_CASE_STOP_HEADER,
  BENCHMARK_CASE_STOP_REASONS,
  CASE_INFERENCE_BODY_MAX_BYTES,
  CASE_INFERENCE_GATEWAY_PATH,
  CASE_INFERENCE_MAX_OUTPUT_TOKENS,
  caseInferenceApiFromPath,
  caseUpstreamHeaders,
  forwardCaseInference,
  handleCaseInference,
  readRequestBody,
  type CaseInferenceDeps,
  type CaseInferencePayer,
} from './case-inference';
import {
  CASE_INFERENCE_MAX_REQUESTS,
  CASE_INFERENCE_MAX_SPEND_MICRODOLLARS,
} from './paid-case-store';

// Use a synthetic origin distinct from any historical literal so the tests fail if production
// stops resolving the gateway origin from the shared OAuth origin table.
vi.mock('@kilocode/uts-contracts', async importOriginal => {
  const actual = await importOriginal<typeof UtsContracts>();
  return {
    ...actual,
    resourceOriginOf: (
      environment: Parameters<typeof actual.resourceOriginOf>[0],
      audience: string
    ) =>
      environment === 'production' && audience === actual.KILO_GATEWAY_AUDIENCE
        ? 'https://canonical-gateway.example.test'
        : actual.resourceOriginOf(environment, audience),
  };
});

const STOP = BENCHMARK_CASE_STOP_HEADER;
const SECRET = 'synthetic-case-inference-secret';
const GATEWAY = 'https://gateway.test';
const PRODUCTION_GATEWAY_ORIGIN = resourceOriginOf('production', KILO_GATEWAY_AUDIENCE);
if (PRODUCTION_GATEWAY_ORIGIN === null) {
  throw new Error('UTS_RESOURCE_ORIGINS names no production AI gateway origin');
}
const MODEL_REQUEST_ID = '44444444-4444-4444-8444-444444444444';

const INVOCATION: BenchmarkCaseInvocation = {
  engineIdentity: 'engine-test',
  runId: 'run-1',
  model: 'vendor/alpha',
  variant: 'high',
  caseId: 'case-a',
  repetition: 0,
  generation: 1,
  startedAt: Date.now(),
};

const PAYER: CaseInferencePayer = {
  ownerType: 'user',
  ownerId: 'user-1',
  modelRequestId: 'model-request-1',
  assignmentId: 'assignment-1',
  usageId: 'usage-1',
  requestId: 'request-1',
  executorUserId: 'bench-user',
  projectId: 'project-1',
  platformOrganizationId: null,
  headers: {
    'x-kilo-benchmark-assignment': 'assignment-envelope',
    authorization: 'Bearer signed',
  },
};

let sqlite: ReturnType<typeof openPaidDatabase>['sqlite'];
let db: D1Database;
let upstream: { url: string; init: RequestInit }[];
let gatewayReplies: Response[];

const AT = '2026-01-01T00:00:00.000Z';

function seedExecutedRequest(
  input: { id?: string; generation?: number; state?: string } = {}
): string {
  const id = input.id ?? crypto.randomUUID();
  sqlite
    .prepare(
      `INSERT INTO paid_model_requests
        (id, engine_identity, model, variant, rep, case_id, generation, state, created_at,
          updated_at)
      VALUES (?, 'engine-test', 'vendor/alpha', 'high', 0, 'case-a', ?, ?, ?, ?)`
    )
    .run(id, input.generation ?? 1, input.state ?? 'admitted', AT, AT);
  return id;
}

function seedAttemptUsage(modelRequestId: string, microdollars: number): void {
  sqlite
    .prepare(
      `INSERT INTO paid_attempt_usage
        (usage_id, model_request_id, request_id, engine_identity, model, variant, rep, case_id,
          generation, owner_type, owner_id, microdollars, platform_covered, created_at)
      VALUES (?, ?, '', 'engine-test', 'vendor/alpha', 'high', 0, 'case-a', 1, 'user', 'user-1',
        ?, 0, ?)`
    )
    .run(crypto.randomUUID(), modelRequestId, microdollars, AT);
}

function seedRun(input: { status?: string; generation?: number; executorRunId?: string } = {}) {
  sqlite
    .prepare(
      `INSERT INTO benchmark_case_runs
        (engine_identity, model, variant, rep, case_id, status, generation, executor_run_id,
          executor_token, platform_covered, result_usable, created_at, updated_at, started_at)
      VALUES ('engine-test', 'vendor/alpha', 'high', 0, 'case-a', ?, ?, ?, 'token-1', 0, 0,
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
    )
    .run(input.status ?? 'running', input.generation ?? 1, input.executorRunId ?? 'run-1');
}

function caseRunStatus(): { status: string } | undefined {
  return sqlite
    .prepare(
      `SELECT status FROM benchmark_case_runs
       WHERE engine_identity = 'engine-test' AND model = 'vendor/alpha' AND variant = 'high'
         AND rep = 0 AND case_id = 'case-a'`
    )
    .get() as { status: string } | undefined;
}

function resetCaseRun(): void {
  sqlite
    .prepare(
      `UPDATE benchmark_case_runs
       SET status = 'running', failure_reason = NULL, settled_at = NULL, settlement_id = NULL
       WHERE engine_identity = 'engine-test' AND model = 'vendor/alpha' AND variant = 'high'
         AND rep = 0 AND case_id = 'case-a'`
    )
    .run();
}

async function request(
  body: unknown = { model: 'vendor/alpha', messages: [{ role: 'user', content: 'hi' }] },
  options: {
    invocation?: BenchmarkCaseInvocation;
    authorization?: string;
    modelRequestId?: string;
  } = {}
): Promise<Request> {
  const issued = await issueCaseInferenceCapability(SECRET, options.invocation ?? INVOCATION);
  return new Request(`https://bench.test${BENCHMARK_CASE_INFERENCE_PATH}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: options.authorization ?? issued.authorization,
      [BENCHMARK_CASE_HEADER]: issued.invocationHeader,
      [BENCHMARK_MODEL_REQUEST_ID_HEADER]: options.modelRequestId ?? MODEL_REQUEST_ID,
    },
    body: JSON.stringify(body),
  });
}

function admissionHeaders(value: 'admitted' | 'refused'): Record<string, string> {
  return { 'x-kilo-benchmark-admission': value };
}

function deps(overrides: Partial<CaseInferenceDeps> = {}): CaseInferenceDeps {
  return {
    capabilitySecrets: [SECRET],
    gatewayBaseUrl: GATEWAY,
    resolvePayer: async () => PAYER,
    refusePayer: async () => true,
    fetchImpl: (async (url: string, init: RequestInit) => {
      upstream.push({ url, init });
      const reply = gatewayReplies.shift();
      if (!reply) throw new Error('no canned gateway reply');
      return reply;
    }) as unknown as typeof fetch,
    ...overrides,
  };
}

/** The JSON body the route forwarded, asserted rather than stringified blindly. */
function forwardedBody(init: RequestInit): unknown {
  if (typeof init.body !== 'string') throw new Error('forwarded body was not a string');
  return JSON.parse(init.body) as unknown;
}

/** Small helper so a test can drive one request through the exported handler. */
async function app_handle(depsValue: CaseInferenceDeps, requestValue: Request): Promise<Response> {
  return handleCaseInference(depsValue, { api: 'chat/completions', request: requestValue, db });
}

function sse(): Response {
  return new Response('data: {"ok":true}\n\n', {
    status: 200,
    headers: { 'content-type': 'text/event-stream', ...admissionHeaders('admitted') },
  });
}

beforeEach(() => {
  const opened = openPaidDatabase();
  sqlite = opened.sqlite;
  db = opened.db;
  upstream = [];
  gatewayReplies = [];
  seedRun();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('case inference route shape', () => {
  it('accepts exactly the three inference APIs', () => {
    expect(caseInferenceApiFromPath(`${BENCHMARK_CASE_INFERENCE_PATH}/chat/completions`)).toBe(
      'chat/completions'
    );
    expect(caseInferenceApiFromPath(`${BENCHMARK_CASE_INFERENCE_PATH}/responses`)).toBe(
      'responses'
    );
    expect(caseInferenceApiFromPath(`${BENCHMARK_CASE_INFERENCE_PATH}/messages`)).toBe('messages');
    expect(caseInferenceApiFromPath(`${BENCHMARK_CASE_INFERENCE_PATH}/models`)).toBeNull();
    expect(caseInferenceApiFromPath('/case-inference/chat/completions/../x')).toBeNull();
  });

  it('strips caller identity and keeps only the signed assignment headers', () => {
    const incoming = new Headers({
      authorization: 'Bearer caller',
      [BENCHMARK_CASE_HEADER]: 'invocation',
      'x-kilo-benchmark-assignment': 'caller-supplied',
      'x-kilo-organization-id': 'org-1',
      'x-forwarded-for': '1.2.3.4',
      cookie: 'session=1',
      'content-type': 'text/plain',
      'openai-beta': 'assistants=v2',
    });
    expect(caseUpstreamHeaders(incoming, PAYER)).toEqual({
      'content-type': 'application/json',
      'x-kilo-benchmark-assignment': 'assignment-envelope',
      authorization: 'Bearer signed',
      'openai-beta': 'assistants=v2',
    });
  });
});

describe('case inference handler', () => {
  it('forwards an authenticated live generation through the single gateway route', async () => {
    gatewayReplies = [sse()];
    const response = await handleCaseInference(deps(), {
      api: 'chat/completions',
      request: await request(),
      db,
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('data: {"ok":true}\n\n');
    expect(upstream).toHaveLength(1);
    expect(upstream[0]?.url).toBe(`${GATEWAY}${CASE_INFERENCE_GATEWAY_PATH}`);
    const first = upstream[0];
    if (!first) throw new Error('no forwarded request');
    expect(forwardedBody(first.init)).toEqual({
      api: 'chat/completions',
      request: { model: 'vendor/alpha', messages: [{ role: 'user', content: 'hi' }] },
    });
    const headers = upstream[0]?.init.headers as Record<string, string>;
    expect(headers['x-kilo-benchmark-assignment']).toBe('assignment-envelope');
    expect(headers.authorization).toBe('Bearer signed');
  });

  it('forwards the assignment with STS only to the canonical gateway and does not follow redirects', async () => {
    gatewayReplies = [sse()];
    const response = await handleCaseInference(
      deps({ gatewayToken: async () => 'service-token' }),
      {
        api: 'chat/completions',
        request: await request(),
        db,
      }
    );
    expect(response.status).toBe(200);
    expect(upstream).toEqual([
      {
        url: `${PRODUCTION_GATEWAY_ORIGIN}${BENCHMARK_CASE_INFERENCE_STS_PATH}`,
        init: expect.objectContaining({
          headers: expect.objectContaining({
            'x-kilo-benchmark-assignment': 'assignment-envelope',
            authorization: 'Bearer service-token',
          }),
          redirect: 'manual',
        }),
      },
    ]);
  });

  it('passes the caller signal into the gateway token read', async () => {
    gatewayReplies = [sse()];
    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    const response = await handleCaseInference(
      deps({
        gatewayToken: async signal => {
          seen = signal;
          return 'service-token';
        },
      }),
      {
        api: 'chat/completions',
        request: new Request(await request(), { signal: controller.signal }),
        db,
      }
    );
    expect(response.status).toBe(200);
    expect(seen).toBeDefined();
    // `Request.signal` is the request's own follower of the caller's controller.
    expect(seen?.aborted).toBe(false);
    controller.abort();
    expect(seen?.aborted).toBe(true);
  });

  it('reports a mint failure as infrastructure without making a gateway call or falling back', async () => {
    const response = await handleCaseInference(deps({ gatewayToken: async () => null }), {
      api: 'chat/completions',
      request: await request(),
      db,
    });
    expect(response.headers.get(BENCHMARK_CASE_STOP_HEADER)).toBe('infra_unavailable');
    expect(upstream).toEqual([]);
  });

  it.each(['deadline', 'cancelled'])(
    'does not dispatch after mint when the request is %s',
    async reason => {
      const abort = new AbortController();
      let now = Date.now();
      const response = await handleCaseInference(
        deps({
          now: () => now,
          gatewayToken: async () => {
            if (reason === 'deadline') now += 15_000;
            else abort.abort();
            return 'service-token';
          },
        }),
        {
          api: 'chat/completions',
          request: new Request(await request(), { signal: abort.signal }),
          db,
        }
      );
      expect(response.ok).toBe(false);
      expect(upstream).toHaveLength(0);
    }
  );

  it('refuses an unsigned or tampered capability before any upstream call', async () => {
    const response = await handleCaseInference(deps(), {
      api: 'chat/completions',
      request: await request(undefined, { authorization: 'Bearer forged' }),
      db,
    });
    expect(response.status).toBe(401);
    expect(upstream).toHaveLength(0);
  });

  it('fails closed when no capability secret is configured', async () => {
    const response = await handleCaseInference(deps({ capabilitySecrets: [] }), {
      api: 'chat/completions',
      request: await request(),
      db,
    });
    expect(response.status).toBe(503);
    expect(response.headers.get(BENCHMARK_CASE_STOP_HEADER)).toBe('infra_unavailable');
    expect(upstream).toHaveLength(0);
  });

  it('refuses a case that is no longer live, an older generation, or another run', async () => {
    const notRunning = await (async () => {
      sqlite.prepare("UPDATE benchmark_case_runs SET status = 'settled', result_usable = 1").run();
      return handleCaseInference(deps(), {
        api: 'chat/completions',
        request: await request(),
        db,
      });
    })();
    expect(notRunning.status).toBe(409);

    sqlite.prepare("UPDATE benchmark_case_runs SET status = 'running'").run();
    const stale = await handleCaseInference(deps(), {
      api: 'chat/completions',
      request: await request(undefined, { invocation: { ...INVOCATION, generation: 2 } }),
      db,
    });
    expect(stale.status).toBe(409);
    const foreignRun = await handleCaseInference(deps(), {
      api: 'chat/completions',
      request: await request(undefined, { invocation: { ...INVOCATION, runId: 'run-other' } }),
      db,
    });
    expect(foreignRun.status).toBe(409);
    expect(upstream).toHaveLength(0);
  });

  it('refuses a body model that differs from the signed model or is an auto alias', async () => {
    const mismatch = await handleCaseInference(deps(), {
      api: 'chat/completions',
      request: await request({ model: 'vendor/other' }),
      db,
    });
    expect(mismatch.status).toBe(400);
    expect(await mismatch.json()).toMatchObject({ error: { code: 'model_mismatch' } });

    const auto = await handleCaseInference(deps(), {
      api: 'chat/completions',
      request: await request({ model: 'kilo-auto/efficient' }),
      db,
    });
    expect(auto.status).toBe(400);
    expect(await auto.json()).toMatchObject({ error: { code: 'auto_model_refused' } });
    expect(upstream).toHaveLength(0);
  });

  it('rejects invalid and over-cap output token limits and completion fan-out', async () => {
    const invalid = [
      { max_tokens: 0 },
      { max_tokens: 1.5 },
      { max_completion_tokens: -1 },
      { max_output_tokens: '100' },
      { thinking: { budget_tokens: 0 } },
      { n: 0 },
    ];
    for (const extra of invalid) {
      resetCaseRun();
      const response = await handleCaseInference(deps(), {
        api: 'chat/completions',
        request: await request({ model: 'vendor/alpha', ...extra }),
        db,
      });
      expect(response.status).toBe(400);
      expect(response.headers.get(STOP)).toBe('case_limit_exceeded');
      expect(await response.json()).toMatchObject({
        error: { code: 'invalid_token_limit' },
      });
      expect(caseRunStatus()).toEqual({ status: 'cancelled' });
    }

    const overCap = [
      { max_tokens: CASE_INFERENCE_MAX_OUTPUT_TOKENS + 1 },
      { max_completion_tokens: CASE_INFERENCE_MAX_OUTPUT_TOKENS + 1 },
      { max_output_tokens: CASE_INFERENCE_MAX_OUTPUT_TOKENS + 1 },
      { thinking: { budget_tokens: CASE_INFERENCE_MAX_OUTPUT_TOKENS + 1 } },
      { n: 2 },
      { best_of: 2 },
    ];
    for (const extra of overCap) {
      resetCaseRun();
      const response = await handleCaseInference(deps(), {
        api: 'chat/completions',
        request: await request({ model: 'vendor/alpha', ...extra }),
        db,
      });
      expect(response.status).toBe(400);
      expect(response.headers.get(STOP)).toBe('case_limit_exceeded');
      expect(await response.json()).toMatchObject({
        error: { code: 'token_limit_exceeded' },
      });
      expect(caseRunStatus()).toEqual({ status: 'cancelled' });
    }
    expect(upstream).toHaveLength(0);

    resetCaseRun();
    gatewayReplies = [sse()];
    const valid = await handleCaseInference(deps(), {
      api: 'chat/completions',
      request: await request({
        model: 'vendor/alpha',
        max_tokens: CASE_INFERENCE_MAX_OUTPUT_TOKENS,
        thinking: { budget_tokens: CASE_INFERENCE_MAX_OUTPUT_TOKENS },
        n: 1,
        best_of: 1,
      }),
      db,
    });
    expect(valid.status).toBe(200);
    expect(upstream).toHaveLength(1);
  });

  it('treats null token limits and fan-out fields as unset', async () => {
    gatewayReplies = [sse()];
    const response = await handleCaseInference(deps(), {
      api: 'chat/completions',
      request: await request({
        model: 'vendor/alpha',
        max_tokens: null,
        max_completion_tokens: null,
        max_output_tokens: null,
        thinking: { budget_tokens: null },
        n: null,
        best_of: null,
      }),
      db,
    });
    expect(response.status).toBe(200);
    expect(upstream).toHaveLength(1);
  });

  it('refuses a case generation that exhausted its request cap before selection', async () => {
    for (let index = 0; index < CASE_INFERENCE_MAX_REQUESTS; index += 1) seedExecutedRequest();
    const resolvePayer = vi.fn(async () => PAYER);
    const response = await handleCaseInference(deps({ resolvePayer }), {
      api: 'chat/completions',
      request: await request(),
      db,
    });
    expect(response.status).toBe(403);
    expect(response.headers.get(STOP)).toBe('case_limit_exceeded');
    expect(await response.json()).toMatchObject({
      error: { code: 'case_request_limit_exceeded' },
    });
    expect(resolvePayer).not.toHaveBeenCalled();
    expect(upstream).toHaveLength(0);
    expect(caseRunStatus()).toEqual({ status: 'cancelled' });
  });

  it('refuses a case generation that exhausted its spend cap before selection', async () => {
    const requestId = seedExecutedRequest();
    seedAttemptUsage(requestId, CASE_INFERENCE_MAX_SPEND_MICRODOLLARS);
    const resolvePayer = vi.fn(async () => PAYER);
    const response = await handleCaseInference(deps({ resolvePayer }), {
      api: 'chat/completions',
      request: await request(),
      db,
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: { code: 'case_spend_limit_exceeded' },
    });
    expect(resolvePayer).not.toHaveBeenCalled();
    expect(upstream).toHaveLength(0);
  });

  it('skips reconciling a clear payer before dispatch', async () => {
    gatewayReplies = [sse()];
    const reconcilePayer = vi.fn(async () => {});
    const response = await handleCaseInference(deps({ reconcilePayer }), {
      api: 'chat/completions',
      request: await request(),
      db,
    });
    expect(response.status).toBe(200);
    expect(reconcilePayer).not.toHaveBeenCalled();
    expect(upstream).toHaveLength(1);
  });

  it('re-checks the spend cap after reconciling prior receipts and before dispatch', async () => {
    const requestId = seedExecutedRequest({ state: 'admitted' });
    sqlite
      .prepare(
        `UPDATE paid_model_requests
         SET owner_type = 'user', owner_id = 'user-1', platform_covered = 0
         WHERE id = ?`
      )
      .run(requestId);
    const response = await handleCaseInference(
      deps({
        reconcilePayer: async () => {
          seedAttemptUsage(requestId, CASE_INFERENCE_MAX_SPEND_MICRODOLLARS);
        },
      }),
      {
        api: 'chat/completions',
        request: await request(),
        db,
      }
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: { code: 'case_spend_limit_exceeded' },
    });
    expect(upstream).toHaveLength(0);
  });

  it('turns a store cap refusal into the same terminal 403 without detaching', async () => {
    const resolvePayer = vi.fn(async () => ({ refused: 'case_request_limit_exceeded' }));
    const refusePayer = vi.fn(async () => true);
    const response = await handleCaseInference(deps({ resolvePayer, refusePayer }), {
      api: 'chat/completions',
      request: await request(),
      db,
    });
    expect(response.status).toBe(403);
    expect(response.headers.get(STOP)).not.toBe('no_payer');
    expect(await response.json()).toMatchObject({
      error: { code: 'case_request_limit_exceeded' },
    });
    expect(refusePayer).not.toHaveBeenCalled();
    expect(upstream).toHaveLength(0);
  });

  it('answers a confirmed gateway pre-upstream budget refusal with a terminal 403 and no detach', async () => {
    const prior = seedExecutedRequest({ state: 'completed' });
    const refusePayer = vi.fn(async () => true);
    const response = await handleCaseInference(
      deps({
        refusePayer,
        fetchImpl: (async (url: string, init: RequestInit) => {
          upstream.push({ url, init });
          // Another request spends the generation to its cap while this one is at the gateway.
          seedAttemptUsage(prior, CASE_INFERENCE_MAX_SPEND_MICRODOLLARS);
          return new Response(
            JSON.stringify({
              error: { code: 'pre_upstream_refused', reason: 'pre_upstream_refused' },
            }),
            {
              status: 403,
              headers: { 'content-type': 'application/json', ...admissionHeaders('refused') },
            }
          );
        }) as unknown as typeof fetch,
      }),
      {
        api: 'chat/completions',
        request: await request(),
        db,
      }
    );
    expect(response.status).toBe(403);
    expect(response.headers.get(STOP)).not.toBe('no_payer');
    expect(await response.json()).toMatchObject({
      error: { code: 'case_budget_exceeded' },
    });
    expect(refusePayer).not.toHaveBeenCalled();
    expect(upstream).toHaveLength(1);
  });

  it('keeps a gateway pre-upstream refusal generic when no cap was exhausted', async () => {
    gatewayReplies = [
      new Response(
        JSON.stringify({ error: { code: 'pre_upstream_refused', reason: 'pre_upstream_refused' } }),
        {
          status: 403,
          headers: { 'content-type': 'application/json', ...admissionHeaders('refused') },
        }
      ),
    ];
    const refusePayer = vi.fn(async () => true);
    const response = await handleCaseInference(deps({ refusePayer }), {
      api: 'chat/completions',
      request: await request(),
      db,
    });
    expect(response.status).toBe(403);
    expect(response.headers.get(STOP)).toBe('infra_unavailable');
    expect(await response.json()).toMatchObject({
      error: { code: 'admission_unknown' },
    });
    expect(refusePayer).not.toHaveBeenCalled();
    expect(upstream).toHaveLength(1);
  });

  it('fails closed when no payer boundary is configured, never inventing a payer', async () => {
    const response = await handleCaseInference(deps({ resolvePayer: undefined }), {
      api: 'chat/completions',
      request: await request(),
      db,
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: 'gateway_jit_unavailable' } });
    expect(upstream).toHaveLength(0);
  });

  it('refuses without an upstream call when no candidate may pay', async () => {
    const response = await handleCaseInference(deps({ resolvePayer: async () => null }), {
      api: 'responses',
      request: await request({ model: 'vendor/alpha', input: 'hi' }),
      db,
    });
    // A typed pre-provider money verdict: 402 with a code the runner may pause on, never a
    // gateway-unavailable 503 that would be read as infrastructure.
    expect(response.status).toBe(402);
    expect(await response.clone().json()).toMatchObject({ error: { code: 'no_payer' } });
    expect(upstream).toHaveLength(0);
  });

  it('keeps an admitted call terminal even when the provider answers 402', async () => {
    let refusals = 0;
    gatewayReplies = [
      new Response(JSON.stringify({ error: { code: 'provider_payment_failed' } }), {
        status: 402,
        headers: { 'content-type': 'application/json', ...admissionHeaders('admitted') },
      }),
    ];
    const response = await handleCaseInference(
      deps({
        refusePayer: async () => {
          refusals += 1;
          return true;
        },
      }),
      { api: 'chat/completions', request: await request(), db }
    );
    expect(response.status).toBe(402);
    expect(refusals).toBe(0);
    expect(upstream).toHaveLength(1);
  });

  it('rotates once on a trusted payment refusal that made no provider call', async () => {
    const refused = new Response(
      JSON.stringify({ error: { code: 'benchmark_payer_refused', reason: 'payment_refused' } }),
      {
        status: 402,
        headers: { 'content-type': 'application/json', ...admissionHeaders('refused') },
      }
    );
    gatewayReplies = [refused, sse()];
    let refusals = 0;
    const resolved: string[] = [];
    let assignments = 0;
    const response = await handleCaseInference(
      deps({
        // The store retires the refused attempt and hands out a *new* assignment for the
        // same model request; handing the same one back would be a repeat, not a rotation.
        resolvePayer: async ({ modelRequestId }) => {
          resolved.push(modelRequestId);
          assignments += 1;
          return { ...PAYER, assignmentId: `assignment-${assignments}` };
        },
        refusePayer: async () => {
          refusals += 1;
          return true;
        },
      }),
      { api: 'chat/completions', request: await request(), db }
    );
    expect(response.status).toBe(200);
    expect(refusals).toBe(1);
    expect(upstream).toHaveLength(2);
    // One model request keeps one identity across the rotation.
    expect(new Set(resolved).size).toBe(1);
  });

  it('parses the request body once and serializes the gateway envelope once across payers', async () => {
    const refused = new Response(
      JSON.stringify({ error: { code: 'benchmark_payer_refused', reason: 'payment_refused' } }),
      {
        status: 402,
        headers: { 'content-type': 'application/json', ...admissionHeaders('refused') },
      }
    );
    gatewayReplies = [refused, sse()];
    const payload = { model: 'vendor/alpha', messages: [{ role: 'user', content: 'hi' }] };
    const rawBody = JSON.stringify(payload);
    const requestValue = await request(payload);
    let assignments = 0;
    const parseSpy = vi.spyOn(JSON, 'parse');
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    let parsedRequestBody = 0;
    let serializedEnvelopes = 0;
    try {
      const response = await handleCaseInference(
        deps({
          resolvePayer: async () => {
            assignments += 1;
            return { ...PAYER, assignmentId: `assignment-${assignments}` };
          },
        }),
        { api: 'chat/completions', request: requestValue, db }
      );
      expect(response.status).toBe(200);
      expect(upstream).toHaveLength(2);
      parsedRequestBody = parseSpy.mock.calls.filter(([value]) => value === rawBody).length;
      serializedEnvelopes = stringifySpy.mock.calls.filter(
        ([value]) =>
          typeof value === 'object' && value !== null && 'api' in value && 'request' in value
      ).length;
    } finally {
      parseSpy.mockRestore();
      stringifySpy.mockRestore();
    }
    expect(parsedRequestBody).toBe(1);
    expect(serializedEnvelopes).toBe(1);
    for (const call of upstream) {
      expect(typeof call.init.body).toBe('string');
      expect(JSON.parse(call.init.body as string)).toEqual({
        api: 'chat/completions',
        request: payload,
      });
    }
  });

  it('returns only the parsed payload so the raw request body is released', async () => {
    const payload = { model: 'vendor/alpha', messages: [{ role: 'user', content: 'hi' }] };
    const result = await readRequestBody(await request(payload), INVOCATION);
    expect(result).toEqual({ ok: true, payload });
  });

  it('stops reading an undeclared oversized body at the byte limit', async () => {
    let sent = 0;
    let cancelled = false;
    // Each chunk is 1 MiB of a three-byte character, so UTF-16 length undercounts it threefold.
    const chunk = new TextEncoder().encode('\u20ac'.repeat(1024 * 1024));
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += chunk.byteLength;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const init: RequestInit & { duplex: 'half' } = { method: 'POST', body: stream, duplex: 'half' };
    const result = await readRequestBody(new Request('https://bench.test/case', init), INVOCATION);

    expect(result).toMatchObject({ ok: false });
    if (result.ok) throw new Error('expected a refusal');
    expect(JSON.stringify(result.response)).toContain('too large');
    expect(cancelled).toBe(true);
    expect(sent).toBeLessThanOrEqual(CASE_INFERENCE_BODY_MAX_BYTES + 3 * chunk.byteLength);
  });

  it('forwards a raw body for direct callers of forwardCaseInference', async () => {
    let forwarded: RequestInit | undefined;
    const response = await forwardCaseInference(
      {
        gatewayBaseUrl: GATEWAY,
        fetchImpl: (async (_url: string, init: RequestInit) => {
          forwarded = init;
          return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } });
        }) as unknown as typeof fetch,
      },
      {
        api: 'chat/completions',
        body: JSON.stringify({ model: 'vendor/alpha' }),
        headers: { 'content-type': 'application/json' },
        deadline: Date.now() + 1000,
        signal: new AbortController().signal,
      }
    );
    expect(response.status).toBe(200);
    expect(JSON.parse(forwarded?.body as string)).toEqual({
      api: 'chat/completions',
      request: { model: 'vendor/alpha' },
    });
  });

  it('tries every payer in turn, so A and B refusing still reaches C', async () => {
    const refusal = (reason: string) =>
      new Response(JSON.stringify({ error: { code: 'benchmark_payer_refused', reason } }), {
        status: 402,
        headers: { 'content-type': 'application/json', ...admissionHeaders('refused') },
      });
    gatewayReplies = [
      refusal('payment_refused'),
      refusal('payment_refused'),
      new Response('data: ok\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream', ...admissionHeaders('admitted') },
      }),
    ];
    // Each resolve hands the store's next candidate: A, B, then C.
    const assigned = ['a', 'b', 'c'];
    let resolved = 0;
    let refusals = 0;
    const response = await handleCaseInference(
      deps({
        resolvePayer: async () => {
          const account = assigned[resolved];
          resolved += 1;
          return account
            ? { ...PAYER, ownerId: `user-${account}`, assignmentId: `assignment-${account}` }
            : null;
        },
        refusePayer: async () => {
          refusals += 1;
          return true;
        },
      }),
      { api: 'chat/completions', request: await request(), db }
    );
    expect(response.status).toBe(200);
    expect(refusals).toBe(2);
    expect(upstream).toHaveLength(3);
  });

  it('answers a real payment refusal that cannot rotate as its own no_payer verdict', async () => {
    gatewayReplies = [
      new Response(
        JSON.stringify({ error: { code: 'benchmark_payer_refused', reason: 'payment_refused' } }),
        {
          status: 402,
          headers: { 'content-type': 'application/json', ...admissionHeaders('refused') },
        }
      ),
    ];
    let resolved = 0;
    const response = await handleCaseInference(
      deps({
        resolvePayer: async () => {
          resolved += 1;
          return PAYER;
        },
        refusePayer: async () => false,
      }),
      { api: 'chat/completions', request: await request(), db }
    );
    // The store proved no other candidate may be tried, so the case stops on our own money
    // verdict rather than a replayed gateway body the runner would have to interpret.
    expect(response.status).toBe(402);
    expect(response.headers.get('x-kilo-benchmark-stop')).toBe('no_payer');
    expect(await response.json()).toMatchObject({ error: { code: 'no_payer' } });
    expect(resolved).toBe(1);
    expect(upstream).toHaveLength(1);
  });

  it('rejects a request without a model request id, and forwards the runner id on retries', async () => {
    const missing = await app_handle(deps(), await request(undefined, { modelRequestId: '' }));
    expect(missing.status).toBe(400);
    expect(await missing.json()).toMatchObject({ error: { code: 'missing_model_request_id' } });
    expect(upstream).toHaveLength(0);

    gatewayReplies = [
      new Response('data: one\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream', ...admissionHeaders('admitted') },
      }),
      new Response('data: two\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream', ...admissionHeaders('admitted') },
      }),
    ];
    const seen: string[] = [];
    const first = await app_handle(
      deps({ resolvePayer: async input => (seen.push(input.modelRequestId), PAYER) }),
      await request()
    );
    await first.text();
    const retry = await app_handle(
      deps({ resolvePayer: async input => (seen.push(input.modelRequestId), PAYER) }),
      await request()
    );
    await retry.text();
    // The same HTTP delivery retried keeps one model request identity: one native call each.
    expect(seen).toEqual([MODEL_REQUEST_ID, MODEL_REQUEST_ID]);
  });

  it('never rotates on an admission-unavailable refusal', async () => {
    gatewayReplies = [
      new Response(
        JSON.stringify({
          error: { code: 'benchmark_payer_refused', reason: 'admission_unavailable' },
        }),
        {
          status: 503,
          headers: { 'content-type': 'application/json', ...admissionHeaders('refused') },
        }
      ),
    ];
    let refusals = 0;
    const response = await handleCaseInference(
      deps({
        refusePayer: async () => {
          refusals += 1;
          return true;
        },
      }),
      { api: 'chat/completions', request: await request(), db }
    );
    expect(response.status).toBe(503);
    expect(refusals).toBe(0);
    expect(upstream).toHaveLength(1);
  });

  it('reports an upstream transport failure as a non-model stop without retrying it', async () => {
    let calls = 0;
    const response = await handleCaseInference(
      deps({
        fetchImpl: (async () => {
          calls += 1;
          throw new Error('socket closed');
        }) as unknown as typeof fetch,
      }),
      { api: 'chat/completions', request: await request(), db }
    );
    expect(response.status).toBe(502);
    expect(calls).toBe(1);
    // A dropped gateway call proves nothing about a provider, so the runner must not grade it.
    expect(response.headers.get('x-kilo-benchmark-stop')).toBe('infra_unavailable');
    expect(await response.json()).toMatchObject({ error: { code: 'upstream_error' } });
  });

  it('refuses a request whose caller disconnected before admission', async () => {
    const controller = new AbortController();
    const pending = await request();
    controller.abort();
    const withSignal = new Request(pending.url, {
      method: 'POST',
      headers: pending.headers,
      body: await pending.text(),
      signal: controller.signal,
    });
    const response = await handleCaseInference(deps(), {
      api: 'chat/completions',
      request: withSignal,
      db,
    });
    expect(response.status).toBe(499);
    expect(upstream).toHaveLength(0);
  });

  it('finishes the provider stream after the runner aborts mid-response', async () => {
    // A provider stream that only completes if the Worker keeps reading it: the native usage
    // writer parses the whole body after close, so a truncated stream would lose the receipt.
    let pulled = 0;
    let finished = false;
    const providerBody = new ReadableStream<Uint8Array>({
      async pull(controller) {
        pulled += 1;
        if (pulled <= 3) {
          controller.enqueue(new TextEncoder().encode(`data: chunk-${pulled}\n\n`));
          return;
        }
        finished = true;
        controller.close();
      },
    });
    const background: Promise<unknown>[] = [];
    gatewayReplies = [
      new Response(providerBody, {
        status: 200,
        headers: { 'content-type': 'text/event-stream', ...admissionHeaders('admitted') },
      }),
    ];
    const response = await handleCaseInference(
      deps({ waitUntil: promise => background.push(promise) }),
      { api: 'chat/completions', request: await request(), db }
    );
    expect(response.status).toBe(200);
    const reader = response.body?.getReader();
    if (!reader) throw new Error('no body');
    // Read one chunk, then disconnect like a paused runner.
    const first = await reader.read();
    expect(first.done).toBe(false);
    await reader.cancel();
    // The independent drain must run the provider stream to completion.
    await Promise.all(background);
    expect(finished).toBe(true);
    expect(pulled).toBeGreaterThan(3);
  });

  it('never drains or forwards a refused gateway reply', async () => {
    let pulled = 0;
    const refusedBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new TextEncoder().encode('{"error":{}}'));
        controller.close();
      },
    });
    gatewayReplies = [
      new Response(refusedBody, {
        status: 402,
        headers: { 'content-type': 'application/json', ...admissionHeaders('refused') },
      }),
    ];
    const background: Promise<unknown>[] = [];
    const response = await handleCaseInference(
      deps({ waitUntil: promise => background.push(promise), refusePayer: async () => false }),
      { api: 'chat/completions', request: await request(), db }
    );
    expect(response.status).toBe(402);
    await Promise.all(background);
    // Only the gateway's own single read produced a chunk; nothing else consumed it.
    expect(pulled).toBe(1);
    expect(upstream).toHaveLength(1);
  });
});

describe('trusted case stop marker', () => {
  const STOP = 'x-kilo-benchmark-stop';

  it('marks an infrastructure stop, never a payment verdict, when no payer boundary exists', async () => {
    const response = await handleCaseInference(deps({ resolvePayer: undefined }), {
      api: 'chat/completions',
      request: await request(),
      db,
    });
    expect(response.status).toBe(503);
    expect(response.headers.get(STOP)).toBe('infra_unavailable');
    expect(await response.json()).toMatchObject({ error: { code: 'gateway_jit_unavailable' } });
    expect(upstream).toHaveLength(0);
  });

  it('marks an exhausted payer rotation as no_payer and not as an outage', async () => {
    const response = await handleCaseInference(deps({ resolvePayer: async () => null }), {
      api: 'chat/completions',
      request: await request(),
      db,
    });
    expect(response.status).toBe(402);
    expect(response.headers.get(STOP)).toBe('no_payer');
    expect(upstream).toHaveLength(0);
  });

  it('marks a dead generation as not_live before reading the body', async () => {
    sqlite.prepare("UPDATE benchmark_case_runs SET status = 'settled'").run();
    const response = await handleCaseInference(deps(), {
      api: 'chat/completions',
      request: await request(),
      db,
    });
    expect(response.status).toBe(409);
    expect(response.headers.get(STOP)).toBe('not_live');
    expect(upstream).toHaveLength(0);
  });

  it('marks a pre-admission cancellation as cancelled, distinct from a pause or a fund stop', async () => {
    const controller = new AbortController();
    const pending = await request();
    controller.abort();
    const withSignal = new Request(pending.url, {
      method: 'POST',
      headers: pending.headers,
      body: await pending.text(),
      signal: controller.signal,
    });
    const response = await handleCaseInference(deps(), {
      api: 'chat/completions',
      request: withSignal,
      db,
    });
    expect(response.status).toBe(499);
    expect(response.headers.get(STOP)).toBe('cancelled');
    expect(upstream).toHaveLength(0);
  });

  it('marks a terminally failed model distinctly from a payment refusal', async () => {
    // One payer kind only: the store's permanent-failure fence decides before any selection,
    // and the route must translate it into its own typed stop, never a money verdict.
    let resolves = 0;
    const response = await handleCaseInference(
      deps({
        resolvePayer: async () => {
          resolves += 1;
          return { refused: 'permanently_failed' };
        },
      }),
      { api: 'chat/completions', request: await request(), db }
    );
    expect(response.status).toBe(409);
    expect(response.headers.get(STOP)).toBe('model_permanently_failed');
    expect(await response.json()).toMatchObject({ error: { code: 'permanently_failed' } });
    expect(resolves).toBe(1);
    expect(upstream).toHaveLength(0);
  });

  it('never lets an admitted reply carry the marker, even when the provider echoes it', async () => {
    // A provider that repeats the Worker's header inside an admitted stream: this route copies
    // only the admission and cache headers, so the echo is dropped before it can reach the
    // runner. Defense in depth on top of the runner's own admission-exempt trust rule.
    gatewayReplies = [
      new Response('data: {"text":"done"}\n\n', {
        status: 200,
        headers: {
          'content-type': 'text/event-stream',
          ...admissionHeaders('admitted'),
          [STOP]: 'no_payer',
        },
      }),
    ];
    const response = await handleCaseInference(deps(), {
      api: 'chat/completions',
      request: await request(),
      db,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('x-kilo-benchmark-admission')).toBe('admitted');
    expect(response.headers.get(STOP)).toBeNull();
  });

  it('keeps an admitted provider 402 free of any stop after a previous native charge', async () => {
    // The billed call is terminal: a later refusal in the same case is what may stop it, and
    // only the Worker's own marker. This 402 is provider-side and carries no marker.
    gatewayReplies = [
      new Response(JSON.stringify({ error: { code: 'provider_payment_failed' } }), {
        status: 402,
        headers: { 'content-type': 'application/json', ...admissionHeaders('admitted') },
      }),
    ];
    const response = await handleCaseInference(deps(), {
      api: 'chat/completions',
      request: await request(),
      db,
    });
    expect(response.status).toBe(402);
    expect(response.headers.get(STOP)).toBeNull();
    expect(await response.json()).toMatchObject({ error: { code: 'provider_payment_failed' } });
    expect(upstream).toHaveLength(1);
  });

  it('pins the Worker wire stop vocabulary, gateway path, and admission headers', () => {
    expect([...BENCHMARK_CASE_STOP_REASONS]).toEqual([
      'paused',
      'no_payer',
      'cancelled',
      'not_live',
      'case_limit_exceeded',
      'infra_unavailable',
      'server_misconfigured',
      'model_permanently_failed',
    ]);
    expect(BENCHMARK_CASE_STOP_HEADER).toBe('x-kilo-benchmark-stop');
    expect(CASE_INFERENCE_GATEWAY_PATH).toBe('/api/gateway/v1/internal/benchmark/case-inference');
    expect([...BENCHMARK_ADMISSION_HEADERS]).toEqual([
      'x-kilo-benchmark-admission',
      'x-kilo-benchmark-usage-id',
      'x-kilo-benchmark-model-request-id',
    ]);
  });
});

describe('a reply that never reached admission', () => {
  /**
   * The production defect this guards: a misconfigured admit callback URL made the gateway
   * answer 503 before any permit, with no admission header at all. Treating "not exactly
   * refused" as admitted stored three case results and readied a profile on a case that never
   * reached a provider — only selections, zero usage.
   */
  it('stops a 503 that carries no admission fact instead of grading it', async () => {
    gatewayReplies = [
      new Response(JSON.stringify({ error: { code: 'benchmark_callback_unreachable' } }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      }),
    ];
    const background: Promise<unknown>[] = [];
    const response = await handleCaseInference(
      deps({ waitUntil: promise => background.push(promise) }),
      { api: 'chat/completions', request: await request(), db }
    );

    expect(response.status).toBe(503);
    // A trusted infrastructure stop, so the runner neither grades nor readies nor replays it.
    expect(response.headers.get('x-kilo-benchmark-stop')).toBe('infra_unavailable');
    expect(await response.json()).toMatchObject({ error: { code: 'admission_unknown' } });
    // Nothing was drained: there is no provider stream to finish for an unadmitted reply.
    await Promise.all(background);
    expect(upstream).toHaveLength(1);
  });

  it('stops a 200 that carries no admission fact rather than streaming it as admitted', async () => {
    // The status alone must not decide this: a route that answered 200 without ever calling
    // admit has still not authorized a provider call.
    gatewayReplies = [
      new Response('data: {"text":"not measured"}\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
    ];
    const response = await handleCaseInference(deps(), {
      api: 'chat/completions',
      request: await request(),
      db,
    });

    expect(response.headers.get('x-kilo-benchmark-stop')).toBe('infra_unavailable');
    // Our own envelope, not the provider's stream: the case was never measured.
    expect(await response.json()).toMatchObject({ error: { code: 'admission_unknown' } });
  });

  it.each([
    ['exact refusal', 'refused', 'server_misconfigured', false, 'server_misconfigured'],
    ['no admission marker', null, 'server_misconfigured', false, 'admission_unknown'],
    ['retryable refusal', 'refused', 'server_misconfigured', true, 'admission_unknown'],
    ['payer reason on a 500', 'refused', 'payment_refused', false, 'admission_unknown'],
  ] as const)(
    'classifies a Gateway configuration error with %s',
    async (_label, admission, reason, retryable, code) => {
      gatewayReplies = [
        Response.json(
          { error: { code: 'server_misconfigured', reason, retryable } },
          { status: 500, headers: admission === null ? {} : admissionHeaders(admission) }
        ),
      ];
      const refusePayer = vi.fn(async () => true);
      const response = await handleCaseInference(deps({ refusePayer }), {
        api: 'chat/completions',
        request: await request(),
        db,
      });

      expect(response.status).toBe(500);
      expect(response.headers.get(BENCHMARK_CASE_STOP_HEADER)).toBe(
        code === 'server_misconfigured' ? code : 'infra_unavailable'
      );
      expect(await response.json()).toMatchObject({ error: { code } });
      expect(refusePayer).not.toHaveBeenCalled();
      expect(upstream).toHaveLength(1);
    }
  );

  it('never rotates or detaches a payer for a rejected assignment envelope', async () => {
    // The gateway answers 401 for an envelope it cannot authenticate. That proves nothing
    // about the payer, so the route must stop without rotating to another account and
    // without detaching this one — a detach here would blame an innocent payer for a
    // Worker signing bug.
    gatewayReplies = [
      new Response(
        JSON.stringify({
          error: {
            code: 'benchmark_assignment_invalid',
            reason: 'assignment_invalid',
            retryable: false,
          },
        }),
        {
          status: 401,
          headers: { 'content-type': 'application/json', ...admissionHeaders('refused') },
        }
      ),
    ];
    let resolutions = 0;
    let refusals = 0;
    const response = await handleCaseInference(
      deps({
        resolvePayer: async () => {
          resolutions += 1;
          return PAYER;
        },
        refusePayer: async () => {
          refusals += 1;
          return true;
        },
      }),
      { api: 'chat/completions', request: await request(), db }
    );

    expect(response.status).toBe(503);
    expect(response.headers.get('x-kilo-benchmark-stop')).toBe('infra_unavailable');
    expect(await response.json()).toMatchObject({ error: { code: 'assignment_invalid' } });
    // Exactly one attempt, no rotation, and crucially NO detach of the payer.
    expect(resolutions).toBe(1);
    expect(refusals).toBe(0);
    expect(upstream).toHaveLength(1);
  });

  it('does not mistake a 401 assignment refusal for a funding verdict', async () => {
    // A status-only check would read 401 as a credential/payment failure. The typed reason
    // must win: no `no_payer`, no pause of the plan, no charge.
    gatewayReplies = [
      new Response(
        JSON.stringify({
          error: { code: 'benchmark_assignment_invalid', reason: 'assignment_invalid' },
        }),
        {
          status: 401,
          headers: { 'content-type': 'application/json', ...admissionHeaders('refused') },
        }
      ),
    ];
    const response = await handleCaseInference(deps(), {
      api: 'chat/completions',
      request: await request(),
      db,
    });

    expect(response.headers.get('x-kilo-benchmark-stop')).not.toBe('no_payer');
    expect(await response.json()).toMatchObject({ error: { code: 'assignment_invalid' } });
  });

  it('still detaches a payer for a genuine payer_unavailable, unlike a bad envelope', async () => {
    // The contrast that makes the new reason meaningful: a resolvable-but-unbillable payer IS
    // this account's problem, so it still detaches. A rejected envelope never does.
    gatewayReplies = [
      new Response(
        JSON.stringify({ error: { code: 'benchmark_payer_refused', reason: 'payer_unavailable' } }),
        {
          status: 402,
          headers: { 'content-type': 'application/json', ...admissionHeaders('refused') },
        }
      ),
      sse(),
    ];
    let refusals = 0;
    let assignments = 0;
    const response = await handleCaseInference(
      deps({
        resolvePayer: async () => {
          assignments += 1;
          return { ...PAYER, assignmentId: `assignment-${assignments}` };
        },
        refusePayer: async () => {
          refusals += 1;
          return true;
        },
      }),
      { api: 'chat/completions', request: await request(), db }
    );

    expect(response.status).toBe(200);
    expect(refusals).toBe(1);
  });

  it('classifies a pre-provider admission_unavailable refusal as infrastructure, not a model outcome', async () => {
    gatewayReplies = [
      new Response(
        JSON.stringify({
          error: { code: 'benchmark_payer_refused', reason: 'admission_unavailable' },
        }),
        {
          status: 503,
          headers: { 'content-type': 'application/json', ...admissionHeaders('refused') },
        }
      ),
    ];
    const response = await handleCaseInference(deps(), {
      api: 'chat/completions',
      request: await request(),
      db,
    });

    expect(response.status).toBe(503);
    expect(response.headers.get('x-kilo-benchmark-stop')).toBe('infra_unavailable');
  });

  it('classifies a closed generation as not live, distinct from a pause or an outage', async () => {
    gatewayReplies = [
      new Response(
        JSON.stringify({ error: { code: 'benchmark_payer_refused', reason: 'generation_closed' } }),
        {
          status: 409,
          headers: { 'content-type': 'application/json', ...admissionHeaders('refused') },
        }
      ),
    ];
    const response = await handleCaseInference(deps(), {
      api: 'chat/completions',
      request: await request(),
      db,
    });

    expect(response.status).toBe(409);
    expect(response.headers.get('x-kilo-benchmark-stop')).toBe('not_live');
  });

  it('stops a lagging receipt as infrastructure without replaying the call', async () => {
    // The gateway reports the payer's earlier permit as unbooked. There is no prior permit in
    // this fixture's store, so nothing can be waited for; the route must still not replay the
    // request — a second forward would open a provider call nobody re-checked.
    gatewayReplies = [
      new Response(
        JSON.stringify({
          error: { code: 'benchmark_payer_refused', reason: 'outstanding_receipt' },
        }),
        {
          status: 409,
          headers: { 'content-type': 'application/json', ...admissionHeaders('refused') },
        }
      ),
    ];
    const response = await handleCaseInference(deps(), {
      api: 'chat/completions',
      request: await request(),
      db,
    });

    expect(upstream).toHaveLength(1);
    expect(response.status).toBe(409);
    expect(response.headers.get('x-kilo-benchmark-stop')).toBe('infra_unavailable');
    expect(await response.json()).toMatchObject({ error: { code: 'receipt_unconfirmed' } });
  });

  it('stops immediately for an ambiguous receipt state without retrying', async () => {
    // `receipt_unconfirmed` is not the recoverable "my own earlier permit blocks me" case, so
    // it must never trigger a second dispatch.
    gatewayReplies = [
      new Response(
        JSON.stringify({
          error: { code: 'benchmark_payer_refused', reason: 'receipt_unconfirmed' },
        }),
        {
          status: 409,
          headers: { 'content-type': 'application/json', ...admissionHeaders('refused') },
        }
      ),
    ];
    const response = await handleCaseInference(deps(), {
      api: 'chat/completions',
      request: await request(),
      db,
    });

    expect(upstream).toHaveLength(1);
    expect(response.headers.get('x-kilo-benchmark-stop')).toBe('infra_unavailable');
  });

  it('never forwards an unclassifiable refusal body for the runner to interpret', async () => {
    gatewayReplies = [
      new Response(JSON.stringify({ error: { code: 'something_new', reason: 'mystery' } }), {
        status: 500,
        headers: { 'content-type': 'application/json', ...admissionHeaders('refused') },
      }),
    ];
    const response = await handleCaseInference(deps(), {
      api: 'chat/completions',
      request: await request(),
      db,
    });

    // Our own trusted stop, and our own envelope — never the gateway's reason text.
    expect(response.headers.get('x-kilo-benchmark-stop')).toBe('infra_unavailable');
    expect(await response.json()).toMatchObject({ error: { code: 'admission_unknown' } });
  });

  it('still streams and charges an admitted provider 4xx', async () => {
    // The distinction that must survive: once the gateway says `admitted`, a provider error is
    // a real measured outcome with possible usage, so it is forwarded untouched and unbilled
    // reclassification never happens.
    gatewayReplies = [
      new Response(JSON.stringify({ error: { code: 'provider_bad_request' } }), {
        status: 400,
        headers: { 'content-type': 'application/json', ...admissionHeaders('admitted') },
      }),
    ];
    const response = await handleCaseInference(deps(), {
      api: 'chat/completions',
      request: await request(),
      db,
    });

    expect(response.status).toBe(400);
    expect(response.headers.get('x-kilo-benchmark-stop')).toBeNull();
    expect(await response.json()).toMatchObject({ error: { code: 'provider_bad_request' } });
  });
});
