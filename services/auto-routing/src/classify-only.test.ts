import { createHmac } from 'node:crypto';
import { ManualClassifyPayloadSchema, manualProofMessage } from '@kilocode/auto-routing-contracts';
import { clearClassificationHotCache } from './decision-cache';
import {
  beginManualRequest,
  markManualRequestLabelFailed,
  writeManualRequestLabel,
} from './manual-request-label-store';
vi.mock('./manual-request-label-store', () => ({
  beginManualRequest: vi.fn(),
  writeManualRequestLabel: vi.fn(),
  markManualRequestLabelFailed: vi.fn(async () => true),
}));
vi.mock('@kilocode/db', () => ({ getWorkerDb: vi.fn(() => ({})) }));
const secret = 'synthetic-test-only-key-'.repeat(2);
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { clearClassifierConfigCache } from './classifier-config';
import type * as ModelClassifierModule from './model-classifier';
import type * as ClassifierConfigModule from './classifier-config';
import { classifyOnlyHandler } from './classify-only';
import type { HonoEnv } from './hono-env';
import type { ClassifierOutput, NormalizedClassifierInput } from '@kilocode/auto-routing-contracts';

const classifyNormalizedInput = vi.hoisted(() => vi.fn());

// Exercise the dormant path with synthetic results only. The real gate is tested separately.
vi.mock('./classifier-config', async importOriginal => {
  const actual = await importOriginal<typeof ClassifierConfigModule>();
  return { ...actual, MANUAL_LABELING_ENABLED: true };
});

vi.mock('./model-classifier', async importOriginal => {
  const actual = await importOriginal<typeof ModelClassifierModule>();
  return { ...actual, classifyNormalizedInput };
});

const configGet = vi.fn();
const cacheRecordClassifierUsage = vi.fn();
const cacheReadConversationState = vi.fn();
const cachePutStickyDecision = vi.fn();
const cachePutEntry = vi.fn();
const cachePutConversationState = vi.fn();
const cacheIdFromName = vi.fn(() => 'cache-do-id');
const writeDataPoint = vi.fn();
const benchmarkFetch = vi.fn();

const env = {
  MANUAL_REQUEST_PROOF_SECRET: secret,
  INTERNAL_API_SECRET_PROD: { get: async () => 'classifier-token' },
  KILO_WEB_API_BASE_URL: 'https://web.example.test',
  AUTO_ROUTING_CONFIG: {
    get: configGet,
    getWithMetadata: async (key: string) => ({ value: await configGet(key), metadata: null }),
    delete: vi.fn(),
    put: vi.fn(),
  },
  BENCHMARK_SERVICE: { fetch: benchmarkFetch },
  AUTO_ROUTING_CLASSIFIER_METRICS_V2: { writeDataPoint },
  AUTO_ROUTING_DECISION_CACHE: {
    idFromName: cacheIdFromName,
    get: () => ({
      readConversationState: cacheReadConversationState,
      recordClassifierUsage: cacheRecordClassifierUsage,
      putEntry: cachePutEntry,
      putStickyDecision: cachePutStickyDecision,
      putConversationState: cachePutConversationState,
    }),
  },
  AUTO_ROUTING_MODE_CONFIG: { idFromName: vi.fn(), get: vi.fn() },
  O11Y_CF_ACCOUNT_ID: 'test-account-id',
  O11Y_CF_AE_API_TOKEN: { get: vi.fn() },
  HYPERDRIVE: { connectionString: 'postgres://worker' },
  OPENROUTER_API_KEY: { get: async () => 'opr-key' },
} as unknown as Env;

const mockClassification: ClassifierOutput = {
  taskType: 'implementation',
  subtaskType: 'feature_development',
  contextComplexity: 'medium',
  reasoningComplexity: 'medium',
  riskLevel: 'low',
  executionMode: 'code_change',
  requiresTools: true,
  confidence: 0.82,
};

const normalizedInput: NormalizedClassifierInput = {
  apiKind: 'chat_completions',
  requestedModel: 'anthropic/claude-sonnet-4',
  systemPromptPrefix: 'You classify auto model routing requests.',
  userPromptPrefix: 'Pick the best model for this request.',
  latestUserPromptPrefix: null,
  messageCount: 3,
  hasTools: true,
  stream: true,
  providerHints: {
    provider: { order: ['anthropic'] },
    providerOptions: { openrouter: { sort: 'price', apiKey: '[REDACTED]' } },
  },
};

function payload(overrides: Record<string, unknown> = {}, metadata: Record<string, unknown> = {}) {
  const parsed = ManualClassifyPayloadSchema.parse({
    manualRequest: {
      requestClaim: 'A'.repeat(43),
      firstUsageId: '01900000-0000-7000-8000-000000000001',
      usageId: '01900000-0000-7000-8000-000000000001',
      stepKind: 'first_step',
      requestedModel: normalizedInput.requestedModel,
      proof: 'A'.repeat(43),
      ...metadata,
    },
    input: normalizedInput,
    userId: 'user-1',
    organizationId: null,
    sessionId: 'task-123',
    machineId: 'machine-1',
    clientRequestId: 'req-1',
    mode: 'code',
    userAgent: 'Kilo-Code/4.106.0',
    bodyBytes: 2048,
    ...overrides,
  });
  parsed.manualRequest.proof = createHmac('sha256', secret)
    .update(manualProofMessage(parsed))
    .digest('base64url');
  return parsed;
}

const backgroundTasks: Promise<unknown>[] = [];
const executionCtx = {
  waitUntil: (promise: Promise<unknown>) => {
    backgroundTasks.push(promise);
  },
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

const app = new Hono<HonoEnv>();
app.post('/classify', classifyOnlyHandler);

function classifyRequest(body: unknown, wire = JSON.stringify(body)) {
  return app.request(
    'https://auto-routing.example.com/classify',
    {
      method: 'POST',
      headers: {
        authorization: 'Bearer classifier-token',
        'content-type': 'application/json',
      },
      body: wire,
    },
    env,
    executionCtx
  );
}

describe('classify-only endpoint', () => {
  beforeEach(() => {
    clearClassifierConfigCache();
    vi.clearAllMocks();
    clearClassificationHotCache();
    vi.mocked(beginManualRequest).mockResolvedValue(true);
    vi.mocked(writeManualRequestLabel).mockResolvedValue(true);
    backgroundTasks.length = 0;
    configGet.mockResolvedValue(null);
    classifyNormalizedInput.mockReset();
    classifyNormalizedInput.mockResolvedValue({
      cost: 0.00000123,
      classifierModel: 'typesafe/jev-1.13',
      classification: mockClassification,
    });
  });

  afterEach(async () => {
    await Promise.all(backgroundTasks.splice(0));
    expect(cacheIdFromName).not.toHaveBeenCalled();
    expect(cacheReadConversationState).not.toHaveBeenCalled();
    expect(cachePutStickyDecision).not.toHaveBeenCalled();
    expect(cachePutEntry).not.toHaveBeenCalled();
    expect(cacheRecordClassifierUsage).not.toHaveBeenCalled();
    expect(env.AUTO_ROUTING_CONFIG.put).not.toHaveBeenCalled();
    expect(env.AUTO_ROUTING_CONFIG.delete).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('rejects missing or altered proof before protected reads', async () => {
    const valid = payload();
    for (const bad of [
      { ...valid, manualRequest: undefined },
      { ...valid, userId: 'other' },
      { ...valid, organizationId: 'other' },
      { ...valid, sessionId: 'other' },
      { ...valid, manualRequest: { ...valid.manualRequest, proof: 'A'.repeat(43) } },
    ]) {
      await expect((await classifyRequest(bad)).json()).resolves.toEqual({
        sampled: false,
        classification: null,
      });
    }
    expect(configGet).not.toHaveBeenCalled();
    expect(beginManualRequest).not.toHaveBeenCalled();
    expect(classifyNormalizedInput).not.toHaveBeenCalled();
  });
  it('rejects duplicate identity fields even if the last field would verify', async () => {
    const valid = payload();
    const duplicate = '{"userId":"other",' + JSON.stringify(valid).slice(1);
    await expect((await classifyRequest(valid, duplicate)).json()).resolves.toEqual({
      sampled: false,
      classification: null,
    });
    expect(configGet).not.toHaveBeenCalled();
    expect(beginManualRequest).not.toHaveBeenCalled();
  });

  it('accepts an attempt exactly 35 days after the first and rejects one millisecond later', async () => {
    const first = payload().manualRequest.firstUsageId;
    const usageIdAt = (delta: number) => {
      const time = Number.parseInt(first.slice(0, 13).replace('-', ''), 16) + delta;
      const hex = time.toString(16).padStart(12, '0');
      return hex.slice(0, 8) + '-' + hex.slice(8) + '-7000-8000-000000000002';
    };
    const last = payload({}, { usageId: usageIdAt(35 * 86_400_000) });
    await expect((await classifyRequest(last)).json()).resolves.toEqual({
      sampled: true,
      classification: mockClassification,
    });
    const late = {
      ...last,
      manualRequest: { ...last.manualRequest, usageId: usageIdAt(35 * 86_400_000 + 1) },
    };
    late.manualRequest.proof = createHmac('sha256', secret)
      .update(manualProofMessage(late))
      .digest('base64url');
    configGet.mockClear();
    await expect((await classifyRequest(late)).json()).resolves.toEqual({
      sampled: false,
      classification: null,
    });
    expect(configGet).not.toHaveBeenCalled();
    expect(beginManualRequest).toHaveBeenCalledTimes(1);
    expect(classifyNormalizedInput).toHaveBeenCalledTimes(1);
  });

  it('keeps one manual label for A1 and A2', async () => {
    const retry = payload({}, { usageId: '01900000-0001-7000-8000-000000000002' });
    vi.mocked(beginManualRequest).mockResolvedValueOnce(true).mockResolvedValue(false);
    for (const body of [payload(), retry, retry]) await classifyRequest(body);
    expect(beginManualRequest).toHaveBeenCalledTimes(3);
    expect(writeManualRequestLabel).toHaveBeenCalledTimes(1);
    expect(classifyNormalizedInput).toHaveBeenCalledTimes(1);
  });
  it('reuses a cached label only for the same tenant and policy', async () => {
    await classifyRequest(payload());
    await classifyRequest(
      payload({ clientRequestId: 'r2' }, { requestClaim: 'B'.repeat(42) + 'A' })
    );
    expect(classifyNormalizedInput).toHaveBeenCalledTimes(1);
    expect(writeManualRequestLabel).toHaveBeenCalledTimes(2);
    await classifyRequest(payload({ organizationId: 'other' }));
    await classifyRequest(payload({ userId: 'other' }));
    expect(classifyNormalizedInput).toHaveBeenCalledTimes(3);
    await expect(
      (await classifyRequest(payload({ allowedClassifiers: {} }))).json()
    ).resolves.toEqual({ sampled: true, classification: null });
    expect(classifyNormalizedInput).toHaveBeenCalledTimes(3);
  });
  it.each(['erased', 'write error'])(
    'reports cost without returning or caching an unpersisted result (%s)',
    async failure => {
      if (failure === 'erased') vi.mocked(writeManualRequestLabel).mockResolvedValueOnce(false);
      else
        vi.mocked(writeManualRequestLabel).mockRejectedValueOnce(new Error('synthetic db failure'));
      await expect((await classifyRequest(payload())).json()).resolves.toEqual({
        sampled: false,
        classification: null,
      });
      expect(writeDataPoint).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          blobs: expect.arrayContaining(['classifier_error:label_not_stored']),
          doubles: [expect.any(Number), 0.00000123, -1, 0],
        })
      );
      await classifyRequest(payload());
      expect(classifyNormalizedInput).toHaveBeenCalledTimes(2);
    }
  );
  it('classifies every manual turn at the default full rate when no KV rate is set', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(Math, 'random').mockReturnValue(1 - Number.EPSILON);
    const response = await classifyRequest(payload());
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      sampled: true,
      classification: mockClassification,
    });
    expect(classifyNormalizedInput).toHaveBeenCalledTimes(1);
  });

  it.each(['malformed', '', '1.01', '-0.5'])(
    'fails closed without calling the classifier for a broken KV rate %j',
    async raw => {
      configGet.mockResolvedValue(raw);
      vi.spyOn(Math, 'random').mockReturnValue(0);
      const response = await classifyRequest(payload());
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ sampled: false, classification: null });
      expect(classifyNormalizedInput).not.toHaveBeenCalled();
    }
  );

  it('fails closed without calling the classifier when the KV rate read fails', async () => {
    configGet.mockRejectedValue(new Error('synthetic KV failure'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const response = await classifyRequest(payload());
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ sampled: false, classification: null });
    expect(classifyNormalizedInput).not.toHaveBeenCalled();
  });

  it('classifies a manual turn at an explicit full rate, without routing or sticky writes', async () => {
    configGet.mockResolvedValue('1');
    const response = await classifyRequest(payload());
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      sampled: true,
      classification: mockClassification,
    });
    expect(classifyNormalizedInput).toHaveBeenCalledTimes(1);
    expect(cacheReadConversationState).not.toHaveBeenCalled();
    expect(cachePutStickyDecision).not.toHaveBeenCalled();
    expect(cachePutEntry).not.toHaveBeenCalled();
    await Promise.all(backgroundTasks.splice(0));
    expect(cacheRecordClassifierUsage).not.toHaveBeenCalled();
    expect(writeDataPoint).toHaveBeenCalledWith(
      expect.objectContaining({
        blobs: expect.arrayContaining(['classified', 'classify_only']),
        doubles: [expect.any(Number), 0.00000123, mockClassification.confidence, 0],
      })
    );
  });

  it('sends nothing to a classifier the policy does not allow', async () => {
    configGet.mockResolvedValue('1');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const response = await classifyRequest(payload({ allowedClassifiers: {} }));
    await expect(response.json()).resolves.toEqual({ sampled: true, classification: null });
    expect(classifyNormalizedInput).not.toHaveBeenCalled();
  });

  it('preserves policy denial when the label failure marker cannot be written', async () => {
    configGet.mockResolvedValue('1');
    const marker = vi.mocked(markManualRequestLabelFailed);
    marker.mockRejectedValueOnce(new Error('private database details'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const response = await classifyRequest(payload({ allowedClassifiers: {} }));

    await expect(response.json()).resolves.toEqual({ sampled: true, classification: null });
    expect(writeDataPoint).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ blobs: expect.arrayContaining(['policy_denied', 'classify_only']) })
    );
    expect(marker).toHaveBeenCalledTimes(1);
    expect(beginManualRequest).toHaveBeenCalledTimes(1);
    expect(writeManualRequestLabel).not.toHaveBeenCalled();
    expect(classifyNormalizedInput).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('auto_routing_manual_failure_write_failed');
    expect(warn.mock.calls.flat().join(' ')).not.toContain('private database details');
  });

  it('sends the caller data policy to the classifier', async () => {
    configGet.mockResolvedValue('1');
    const classifierProvider = { data_collection: 'deny' };
    await classifyRequest(payload({ classifierProvider }));
    expect(classifyNormalizedInput).toHaveBeenCalledWith(
      env,
      normalizedInput,
      expect.any(String),
      executionCtx,
      classifierProvider,
      undefined
    );
  });

  it('returns a null label when the classifier fails, but reports the turn as selected', async () => {
    configGet.mockResolvedValue('1');
    classifyNormalizedInput.mockRejectedValue(new Error('classifier down'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const response = await classifyRequest(payload());
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      sampled: true,
      classification: null,
    });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('"event":"auto_routing_classify_only_failed"')
    );
    await Promise.all(backgroundTasks.splice(0));
    expect(cacheRecordClassifierUsage).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('never writes a customer usage row even when a paid failure carries a billed cost', async () => {
    configGet.mockResolvedValue('1');
    const { ClassifierRunError } = await import('./model-classifier');
    classifyNormalizedInput.mockRejectedValue(
      new ClassifierRunError('invalid response', {
        cost: 0.000005,
        classifierModel: 'typesafe/jev-1.13',
        failureStage: 'invalid_response',
      })
    );
    const response = await classifyRequest(payload());
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ sampled: true, classification: null });
    await Promise.all(backgroundTasks.splice(0));
    expect(cacheRecordClassifierUsage).not.toHaveBeenCalled();
    expect(writeDataPoint).toHaveBeenCalledWith(
      expect.objectContaining({
        blobs: expect.arrayContaining(['classifier_error:invalid_response', 'classify_only']),
        doubles: [0, 0.000005, -1, 0],
      })
    );
  });

  it('throttles a fractional rate: classifies below the cutoff and skips at or above it', async () => {
    configGet.mockResolvedValue('0.5');
    const random = vi.spyOn(Math, 'random');
    random.mockReturnValue(0.9);
    const skipped = await classifyRequest(payload());
    await expect(skipped.json()).resolves.toEqual({
      sampled: false,
      classification: null,
    });
    expect(classifyNormalizedInput).not.toHaveBeenCalled();

    random.mockReturnValue(0.5);
    const atCutoff = await classifyRequest(payload());
    await expect(atCutoff.json()).resolves.toEqual({ sampled: false, classification: null });
    expect(classifyNormalizedInput).not.toHaveBeenCalled();

    random.mockReturnValue(0.1);
    const classified = await classifyRequest(payload());
    await expect(classified.json()).resolves.toEqual({
      sampled: true,
      classification: mockClassification,
    });
    expect(classifyNormalizedInput).toHaveBeenCalledTimes(1);
    random.mockRestore();
  });

  it('never invokes the classifier when the kill switch rate is zero, even on a valid turn', async () => {
    configGet.mockResolvedValue('0');
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const response = await classifyRequest(payload());
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ sampled: false, classification: null });
    expect(classifyNormalizedInput).not.toHaveBeenCalled();
  });

  it('classifies every turn at rate one even at the largest random draw', async () => {
    configGet.mockResolvedValue('1');
    vi.spyOn(Math, 'random').mockReturnValue(1 - Number.EPSILON);
    const response = await classifyRequest(payload());
    await expect(response.json()).resolves.toEqual({
      sampled: true,
      classification: mockClassification,
    });
    expect(classifyNormalizedInput).toHaveBeenCalledWith(
      env,
      normalizedInput,
      expect.any(String),
      executionCtx,
      undefined,
      undefined
    );
  });

  it('isolates an analytics failure from a successful synthetic classification', async () => {
    configGet.mockResolvedValue('1');
    writeDataPoint.mockImplementationOnce(() => {
      throw new Error('analytics unavailable');
    });
    const response = await classifyRequest(payload());
    await expect(response.json()).resolves.toEqual({
      sampled: true,
      classification: mockClassification,
    });
    expect(classifyNormalizedInput).toHaveBeenCalledTimes(1);
  });

  it('does not log classifier errors that may contain prompt or credential data', async () => {
    configGet.mockResolvedValue('1');
    classifyNormalizedInput.mockRejectedValue(new Error('private prompt and secret token'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const response = await classifyRequest(payload());
    await expect(response.json()).resolves.toEqual({ sampled: true, classification: null });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('auto_routing_classify_only_failed'));
    expect(warn.mock.calls.flat().join(' ')).not.toContain('private prompt and secret token');
  });

  it('rejects malformed JSON without classification', async () => {
    const response = await app.request(
      'https://auto-routing.example.com/classify',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{',
      },
      env,
      executionCtx
    );
    expect(response.status).toBe(400);
    expect(classifyNormalizedInput).not.toHaveBeenCalled();
  });

  it('rejects an invalid payload with 400 without classifying', async () => {
    configGet.mockResolvedValue('1');
    const response = await classifyRequest({ input: {}, userId: 'user-1' });
    expect(response.status).toBe(400);
    expect(classifyNormalizedInput).not.toHaveBeenCalled();
  });
});
