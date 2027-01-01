import { describe, it, expect } from 'vitest';
import {
  BENCHMARK_PLATFORM_PROJECT_ID,
  BENCHMARK_PROJECT_PREFIX,
  BENCHMARK_PROJECT_SLUG_PATTERN,
  benchmarkProjectId,
  isBenchmarkProjectId,
  parseBenchmarkProjectId,
} from './benchmark-project';
import { CUSTOM_ROUTER_SLUG_PATTERN } from './custom-router';
import { OwnerTypeSchema } from './owner';
import {
  BENCHMARK_ADMISSION_HEADERS,
  BENCHMARK_CASE_CLOCK_SKEW_MS,
  BENCHMARK_CASE_HEADER,
  BENCHMARK_CASE_INFERENCE_BODY_MAX_BYTES,
  BENCHMARK_CASE_INFERENCE_GATEWAY_PATH,
  BENCHMARK_CASE_INFERENCE_MAX_OUTPUT_TOKENS,
  BENCHMARK_CASE_INFERENCE_PATH,
  BENCHMARK_CASE_INFERENCE_STS_PATH,
  BENCHMARK_CASE_INFERENCE_URL_PATH,
  BENCHMARK_CASE_MAX_ENCODED_LENGTH,
  BENCHMARK_CASE_PROTOCOL_ENV,
  BENCHMARK_CASE_RESULT_BODY_MAX_BYTES,
  BENCHMARK_CASE_RESULT_HEADER,
  BENCHMARK_CASE_RESULT_SCOPE,
  BENCHMARK_CASE_STOP_HEADER,
  BENCHMARK_CASE_TTL_MS,
  BENCHMARK_CASE_STOP_REASONS,
  BENCHMARK_CONTAINER_DELIVERY_WINDOW_MS,
  BENCHMARK_CONTROL_TOKEN_HEADER,
  BENCHMARK_DELIVERY_STATE_HEADER,
  BENCHMARK_INFERENCE_APIS,
  BENCHMARK_PAYER_TYPES,
  BENCHMARK_PROBE_BODY_MAX_BYTES,
  BENCHMARK_PROBE_RESPONSE_MAX_BYTES,
  BENCHMARK_RESULT_DELIVERY_ATTEMPT_TIMEOUT_MS,
  BENCHMARK_RESULT_DELIVERY_HEADROOM_MS,
  BENCHMARK_RESULT_DELIVERY_RETRY_DELAYS_MS,
  BenchmarkCaseIdentitySchema,
  BenchmarkCaseInvocationSchema,
  BenchmarkCaseStopReasonSchema,
  BenchmarkGatewayAssignmentSchema,
  BenchmarkInferenceApiSchema,
  BenchmarkPayerSchema,
  BenchmarkPayerTypeSchema,
  BenchmarkUsageReceiptSchema,
  benchmarkCaseProtocolConfig,
  exceedsUtf8ByteLimit,
  isBenchmarkCaseStopReason,
} from './benchmark-inference';

const ROUTER_ID = '6f1c2f3a-1111-4a2b-8c3d-4e5f60718293';

describe('exceedsUtf8ByteLimit', () => {
  it('matches TextEncoder at and around each UTF-8 encoding width', () => {
    expect(exceedsUtf8ByteLimit('', 0)).toBe(false);
    for (const value of [
      'a',
      '\u00e9',
      '\u20ac',
      '\u{1f600}',
      '\ud800',
      '\udc00',
      '\ud83d\u{1f600}',
    ]) {
      const bytes = new TextEncoder().encode(value).byteLength;
      expect(exceedsUtf8ByteLimit(value, bytes)).toBe(false);
      expect(exceedsUtf8ByteLimit(value, bytes - 1)).toBe(true);
    }
  });
});

describe('benchmark inference wire contract', () => {
  it('keeps the case-stop header and reasons canonical', () => {
    expect(BENCHMARK_CASE_STOP_HEADER).toBe('x-kilo-benchmark-stop');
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
    expect(BenchmarkCaseStopReasonSchema.options).toEqual([...BENCHMARK_CASE_STOP_REASONS]);
    for (const reason of BENCHMARK_CASE_STOP_REASONS) {
      expect(BenchmarkCaseStopReasonSchema.parse(reason)).toBe(reason);
      expect(isBenchmarkCaseStopReason(reason)).toBe(true);
    }
    expect(isBenchmarkCaseStopReason('unknown_stop')).toBe(false);
  });

  it('keeps the admission headers and inference endpoints canonical', () => {
    expect([...BENCHMARK_ADMISSION_HEADERS]).toEqual([
      'x-kilo-benchmark-admission',
      'x-kilo-benchmark-usage-id',
      'x-kilo-benchmark-model-request-id',
    ]);
    expect([...BENCHMARK_INFERENCE_APIS]).toEqual(['chat/completions', 'messages', 'responses']);
    expect(BenchmarkInferenceApiSchema.options).toEqual([...BENCHMARK_INFERENCE_APIS]);
    expect(BENCHMARK_CASE_INFERENCE_PATH).toBe('/case-inference');
    expect(BENCHMARK_CASE_INFERENCE_GATEWAY_PATH).toBe('/internal/benchmark/case-inference');
    expect(BENCHMARK_CASE_INFERENCE_URL_PATH).toBe(
      '/api/gateway/v1/internal/benchmark/case-inference'
    );
    expect(BENCHMARK_CASE_INFERENCE_STS_PATH).toBe('/api/v1/internal/benchmark/case-inference');
    expect(BENCHMARK_CASE_HEADER).toBe('x-kilo-benchmark-case');
    expect(BENCHMARK_CASE_RESULT_HEADER).toBe('x-kilo-benchmark-case-result');
    expect(BENCHMARK_CASE_RESULT_SCOPE).toBe('auto-routing-benchmark:case-result');
    expect(BENCHMARK_CONTROL_TOKEN_HEADER).toBe('x-kilo-benchmark-control-token');
    expect(BENCHMARK_DELIVERY_STATE_HEADER).toBe('x-kilo-benchmark-delivery-state');
    expect(BENCHMARK_CASE_INFERENCE_BODY_MAX_BYTES).toBe(8 * 1024 * 1024);
    expect(BENCHMARK_CASE_RESULT_BODY_MAX_BYTES).toBe(8 * 1024 * 1024);
    expect(BENCHMARK_PROBE_BODY_MAX_BYTES).toBe(8 * 1024 * 1024);
    expect(BENCHMARK_PROBE_RESPONSE_MAX_BYTES).toBe(8 * 1024 * 1024);
    expect(BENCHMARK_CASE_INFERENCE_MAX_OUTPUT_TOKENS).toBe(128_000);
    const protocol = benchmarkCaseProtocolConfig();
    expect(BENCHMARK_CASE_PROTOCOL_ENV).toBe('KILO_BENCHMARK_CASE_PROTOCOL');
    // The container accepts only wire version 1; pin the literal so constant drift fails.
    expect(protocol.version).toBe(1);
    expect(protocol).toEqual({
      version: 1,
      caseCapabilityTtlMs: BENCHMARK_CASE_TTL_MS,
      inferencePath: BENCHMARK_CASE_INFERENCE_PATH,
      bodyMaxBytes: BENCHMARK_CASE_INFERENCE_BODY_MAX_BYTES,
      probeBodyMaxBytes: BENCHMARK_PROBE_BODY_MAX_BYTES,
      probeResponseMaxBytes: BENCHMARK_PROBE_RESPONSE_MAX_BYTES,
      resultDelivery: {
        retryDelaysMs: [1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 45_000, 60_000, 60_000],
        attemptTimeoutMs: 10_000,
      },
      headers: {
        admission: 'x-kilo-benchmark-admission',
        usageId: 'x-kilo-benchmark-usage-id',
        modelRequestId: 'x-kilo-benchmark-model-request-id',
        case: BENCHMARK_CASE_HEADER,
        caseResult: BENCHMARK_CASE_RESULT_HEADER,
        controlToken: BENCHMARK_CONTROL_TOKEN_HEADER,
        deliveryState: BENCHMARK_DELIVERY_STATE_HEADER,
        stop: BENCHMARK_CASE_STOP_HEADER,
      },
      stopReasons: [...BENCHMARK_CASE_STOP_REASONS],
    });
    expect(BENCHMARK_RESULT_DELIVERY_RETRY_DELAYS_MS).toEqual([
      1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 45_000, 60_000, 60_000,
    ]);
    expect(BENCHMARK_RESULT_DELIVERY_ATTEMPT_TIMEOUT_MS).toBe(10_000);
    expect(BENCHMARK_RESULT_DELIVERY_HEADROOM_MS).toBe(95_000);
    expect(BENCHMARK_CONTAINER_DELIVERY_WINDOW_MS).toBe(420_000);
    const retryScheduleMs =
      (BENCHMARK_RESULT_DELIVERY_RETRY_DELAYS_MS.length + 1) *
        BENCHMARK_RESULT_DELIVERY_ATTEMPT_TIMEOUT_MS +
      BENCHMARK_RESULT_DELIVERY_RETRY_DELAYS_MS.reduce((total, delay) => total + delay, 0);
    expect(BENCHMARK_CONTAINER_DELIVERY_WINDOW_MS).toBeGreaterThan(retryScheduleMs);
  });

  it('keeps one canonical benchmark payer type vocabulary', () => {
    expect([...BENCHMARK_PAYER_TYPES]).toEqual(['user', 'organization']);
    expect(BenchmarkPayerTypeSchema.options).toEqual([...BENCHMARK_PAYER_TYPES]);
    expect(BenchmarkPayerSchema.shape.type).toBe(BenchmarkPayerTypeSchema);
    const receiptPayerType = BenchmarkUsageReceiptSchema.shape.payerType;
    expect(receiptPayerType.unwrap()).toBe(BenchmarkPayerTypeSchema);
    for (const payerType of BENCHMARK_PAYER_TYPES) {
      expect(BenchmarkPayerSchema.parse({ type: payerType, id: 'payer-1' }).type).toBe(payerType);
      const receipt = BenchmarkUsageReceiptSchema.parse({
        usageId: ROUTER_ID,
        status: 'recorded',
        microdollars: 1,
        payerType,
        payerId: 'payer-1',
        projectId: null,
        requestedModel: null,
        model: null,
        createdAt: null,
      });
      expect(receipt.payerType).toBe(payerType);
    }
    expect(BenchmarkPayerSchema.safeParse({ type: 'team', id: 'payer-1' }).success).toBe(false);
    expect(BenchmarkPayerTypeSchema.safeParse('team').success).toBe(false);
  });

  it('keeps one canonical case credential validity policy', () => {
    expect(BENCHMARK_CASE_TTL_MS).toBe(15 * 60_000);
    expect(BENCHMARK_CASE_CLOCK_SKEW_MS).toBe(5_000);
    expect(BENCHMARK_CASE_MAX_ENCODED_LENGTH).toBe(4096);
  });
});

describe('benchmark project id', () => {
  it('formats and round-trips a pool id', () => {
    const id = benchmarkProjectId({ scope: 'org', slug: 'my-pool', routerId: ROUTER_ID });
    expect(id).toBe(`${BENCHMARK_PROJECT_PREFIX} / org/my-pool/${ROUTER_ID}`);
    expect(parseBenchmarkProjectId(id)).toEqual({
      scope: 'org',
      slug: 'my-pool',
      routerId: ROUTER_ID,
    });
  });

  it('shares the custom-router slug grammar and owner scope vocabulary', () => {
    expect(BENCHMARK_PROJECT_SLUG_PATTERN).toBe(CUSTOM_ROUTER_SLUG_PATTERN);
    for (const scope of OwnerTypeSchema.options) {
      const id = benchmarkProjectId({ scope, slug: 'my-pool', routerId: ROUTER_ID });
      expect(parseBenchmarkProjectId(id)).toEqual({
        scope,
        slug: 'my-pool',
        routerId: ROUTER_ID,
      });
    }
  });

  it('refuses to emit an unparseable id', () => {
    expect(() =>
      benchmarkProjectId({ scope: 'user', slug: 'Bad Slug', routerId: ROUTER_ID })
    ).toThrow();
    expect(() =>
      benchmarkProjectId({ scope: 'user', slug: 'ok', routerId: 'not-a-uuid' })
    ).toThrow();
  });

  it('rejects lookalikes instead of accepting a bare prefix', () => {
    for (const value of [
      `${BENCHMARK_PROJECT_PREFIX} / junk`,
      `${BENCHMARK_PROJECT_PREFIX} / user/pool/not-a-uuid`,
      `${BENCHMARK_PROJECT_PREFIX} / user/Bad/pool/${ROUTER_ID}`,
      `${BENCHMARK_PROJECT_PREFIX} / team/p/${ROUTER_ID}`,
      'handbook',
      null,
    ]) {
      expect(parseBenchmarkProjectId(value)).toBeNull();
      expect(isBenchmarkProjectId(value)).toBe(false);
    }
  });

  it('treats the platform value as reserved but not a pool', () => {
    expect(isBenchmarkProjectId(BENCHMARK_PLATFORM_PROJECT_ID)).toBe(true);
    expect(parseBenchmarkProjectId(BENCHMARK_PLATFORM_PROJECT_ID)).toBeNull();
  });

  it('accepts RFC 9562 versions 1-8 plus nil and max UUIDs case-insensitively', () => {
    for (const routerId of [
      '00000000-0000-1000-8000-000000000000',
      '00000000-0000-0000-0000-000000000000',
      'ffffffff-ffff-ffff-ffff-ffffffffffff',
    ]) {
      const id = benchmarkProjectId({ scope: 'user', slug: 'pool', routerId });
      expect(parseBenchmarkProjectId(id)).toEqual({ scope: 'user', slug: 'pool', routerId });
    }
    const upper = ROUTER_ID.toUpperCase();
    expect(parseBenchmarkProjectId(`${BENCHMARK_PROJECT_PREFIX} / user/pool/${upper}`)).toEqual({
      scope: 'user',
      slug: 'pool',
      routerId: upper,
    });
    const tooLong = `${BENCHMARK_PROJECT_PREFIX} / user/pool/${'a'.repeat(250)}`;
    expect(parseBenchmarkProjectId(tooLong)).toBeNull();
    expect(parseBenchmarkProjectId(undefined)).toBeNull();
    expect(parseBenchmarkProjectId('')).toBeNull();
  });
});

describe('benchmark case invocation schema', () => {
  it('keeps the encoded identity key order and derives from the shared identity bounds', () => {
    const parsed = BenchmarkCaseInvocationSchema.parse({
      engineIdentity: 'engine',
      runId: 'run',
      model: 'openai/gpt-4o',
      variant: '',
      caseId: 'case',
      repetition: 0,
      generation: 1,
      startedAt: 1,
    });
    expect(Object.keys(parsed)).toEqual(Object.keys(BenchmarkCaseInvocationSchema.shape));
    expect(Object.keys(BenchmarkCaseIdentitySchema.shape)).toEqual([
      'runId',
      'model',
      'variant',
      'caseId',
      'repetition',
    ]);
    expect(Object.keys(parsed)).toEqual([
      'engineIdentity',
      'runId',
      'model',
      'variant',
      'caseId',
      'repetition',
      'generation',
      'startedAt',
    ]);
  });
});

describe('benchmark assignment schema', () => {
  const base = {
    engineIdentity: 'engine',
    runId: 'run',
    model: 'openai/gpt-4o',
    variant: '',
    caseId: 'case',
    repetition: 0,
    generation: 1,
    startedAt: 1,
    api: 'chat/completions' as const,
    modelRequestId: '11111111-1111-4111-8111-111111111111',
    assignmentId: '22222222-2222-4222-8222-222222222222',
    requestId: '33333333-3333-4333-8333-333333333333',
    usageId: '44444444-4444-4444-8444-444444444444',
    payer: { type: 'user' as const, id: 'user-1' },
    actorUserId: 'user-1',
    executorUserId: 'bot',
    platformOrganizationId: null,
  };

  it('accepts a coherent paid assignment', () => {
    const parsed = BenchmarkGatewayAssignmentSchema.safeParse({
      ...base,
      projectId: benchmarkProjectId({ scope: 'user', slug: 'p', routerId: ROUTER_ID }),
    });
    expect(parsed.success).toBe(true);
  });

  it('rejects a payer without a paid request, and a paid request without a payer', () => {
    expect(
      BenchmarkGatewayAssignmentSchema.safeParse({
        ...base,
        requestId: null,
        projectId: BENCHMARK_PLATFORM_PROJECT_ID,
        platformOrganizationId: null,
      }).success
    ).toBe(false);
    expect(
      BenchmarkGatewayAssignmentSchema.safeParse({
        ...base,
        payer: null,
        projectId: BENCHMARK_PLATFORM_PROJECT_ID,
      }).success
    ).toBe(false);
  });

  it('requires the platform project for a platform call and a matching pool scope otherwise', () => {
    expect(
      BenchmarkGatewayAssignmentSchema.safeParse({
        ...base,
        payer: null,
        requestId: null,
        projectId: BENCHMARK_PLATFORM_PROJECT_ID,
        platformOrganizationId: '7a1c2f3a-1111-4a2b-8c3d-4e5f60718293',
      }).success
    ).toBe(true);
    // org payer with a user-scope project is refused
    expect(
      BenchmarkGatewayAssignmentSchema.safeParse({
        ...base,
        payer: { type: 'organization', id: 'org-1' },
        actorUserId: 'actor-1',
        projectId: benchmarkProjectId({ scope: 'user', slug: 'p', routerId: ROUTER_ID }),
      }).success
    ).toBe(false);
  });

  it('requires a personal payer to be its own actor', () => {
    expect(
      BenchmarkGatewayAssignmentSchema.safeParse({
        ...base,
        actorUserId: 'someone-else',
        projectId: benchmarkProjectId({ scope: 'user', slug: 'p', routerId: ROUTER_ID }),
      }).success
    ).toBe(false);
  });
});
