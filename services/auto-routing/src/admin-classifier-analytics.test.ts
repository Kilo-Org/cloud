import { createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import {
  ManualClassifyPayloadSchema,
  manualProofMessage,
  type AutoRoutingClassifierAnalyticsResponse,
  type ClassifierOutput,
  type NormalizedClassifierInput,
} from '@kilocode/auto-routing-contracts';
import { ClassifierRunError } from '@kilocode/auto-routing-contracts/classifier';
import type * as ClassifierConfigModule from './classifier-config';
import type * as ModelClassifierModule from './model-classifier';
import type * as SecretsModule from './secrets';
import { clearClassifierConfigCache } from './classifier-config';
import { classifierAnalyticsHandler } from './admin-classifier-analytics';
import { writeClassifierMetricsDataPoint } from './classifier-analytics';
import { classifyOnlyHandler } from './classify-only';
import type { HonoEnv } from './hono-env';

const classifyNormalizedInput = vi.hoisted(() => vi.fn());
const manualProofSecret = 'synthetic-manual-proof-secret-for-tests';

// Synthetic classify-only rows only; the real disabled gate is covered by
// classify-only-disabled.test.ts.
vi.mock('./classifier-config', async importOriginal => ({
  ...(await importOriginal<typeof ClassifierConfigModule>()),
  MANUAL_LABELING_ENABLED: true,
}));

vi.mock('./model-classifier', async importOriginal => ({
  ...(await importOriginal<typeof ModelClassifierModule>()),
  classifyNormalizedInput,
}));

vi.mock('./secrets', async importOriginal => ({
  ...(await importOriginal<typeof SecretsModule>()),
  readAutoRoutingSecret: vi.fn(async () => 'analytics-token'),
}));

vi.mock('@kilocode/db', () => ({ getWorkerDb: vi.fn(() => ({})) }));
vi.mock('./manual-request-label-store', () => ({
  beginManualRequest: vi.fn(async () => true),
  writeManualRequestLabel: vi.fn(async () => true),
  markManualRequestLabelFailed: vi.fn(async () => true),
}));

type DataPoint = { indexes: string[]; blobs: string[]; doubles: number[] };

const BLOB_COUNT = 10;
const DOUBLE_COUNT = 4;

// Executes the admin handler's Analytics Engine SQL against SQLite. Only the
// ClickHouse constructs those queries use are translated; an untranslated
// construct fails the query instead of being silently ignored.
function createAnalyticsEngine() {
  const db = new DatabaseSync(':memory:');
  const blobColumns = Array.from({ length: BLOB_COUNT }, (_, i) => `blob${i + 1} TEXT`);
  const doubleColumns = Array.from({ length: DOUBLE_COUNT }, (_, i) => `double${i + 1} REAL`);
  db.exec(
    `CREATE TABLE auto_routing_classifier_metrics_v2 (
      timestamp TEXT, _sample_interval REAL, index1 TEXT,
      ${[...blobColumns, ...doubleColumns].join(', ')}
    )`
  );
  db.function('startsWith', (value, prefix) => (String(value).startsWith(String(prefix)) ? 1 : 0));
  let pairs: Array<[number, number]> = [];
  db.aggregate('quantileExactWeighted95', {
    start: () => {
      pairs = [];
      return 0;
    },
    step: (accumulator, value, weight) => {
      pairs.push([Number(value), Number(weight)]);
      return accumulator;
    },
    result: () => {
      const sorted = pairs.filter(([, weight]) => weight > 0).sort(([a], [b]) => a - b);
      const total = sorted.reduce((sum, [, weight]) => sum + weight, 0);
      if (total === 0) return null;
      let cumulative = 0;
      for (const [value, weight] of sorted) {
        cumulative += weight;
        if (cumulative >= 0.95 * total) return value;
      }
      return null;
    },
  });

  const insert = db.prepare(
    `INSERT INTO auto_routing_classifier_metrics_v2 VALUES (datetime('now'), 1, ?, ${Array.from(
      { length: BLOB_COUNT + DOUBLE_COUNT },
      () => '?'
    ).join(', ')})`
  );

  // Analytics Engine documents unwritten blobs as ''. Historic rows are also
  // stored with NULL to cover a backend that materializes them as SQL NULL.
  function store(point: DataPoint, missingBlob: '' | null = '') {
    const blobs = Array.from({ length: BLOB_COUNT }, (_, i) => point.blobs[i] ?? missingBlob);
    const doubles = Array.from({ length: DOUBLE_COUNT }, (_, i) => point.doubles[i] ?? 0);
    insert.run(point.indexes[0] ?? '', ...blobs, ...doubles);
  }

  function translate(sql: string): string {
    return sql
      .replace(/FORMAT JSON/, '')
      .replace(
        /NOW\(\) - INTERVAL '(\d+)' (HOUR|DAY)/g,
        (_, amount: string, unit: string) => `datetime('now', '-${amount} ${unit.toLowerCase()}s')`
      )
      .replace(/quantileExactWeighted\(0\.95\)\(/g, 'quantileExactWeighted95(')
      .replace(/avgIf\((\w+), ([^)]+)\)/g, 'avg(CASE WHEN $2 THEN $1 END)')
      .replace(/\b(?:IF|if)\(/g, 'iif(');
  }

  async function fetch(_url: string, init: RequestInit): Promise<Response> {
    const sql = typeof init.body === 'string' ? init.body : '';
    const data = db.prepare(translate(sql)).all();
    return new Response(JSON.stringify({ data }), { status: 200 });
  }

  return { db, store, translate, fetch };
}

const decisionClassification: ClassifierOutput = {
  taskType: 'implementation',
  subtaskType: 'feature_development',
  contextComplexity: 'medium',
  reasoningComplexity: 'medium',
  riskLevel: 'low',
  executionMode: 'code_change',
  requiresTools: true,
  confidence: 0.8,
};

const manualClassification: ClassifierOutput = {
  ...decisionClassification,
  taskType: 'debugging',
  subtaskType: 'test_repair',
  confidence: 0.3,
};

const normalizedInput: NormalizedClassifierInput = {
  apiKind: 'chat_completions',
  requestedModel: 'synthetic/requested-model',
  systemPromptPrefix: null,
  userPromptPrefix: 'Synthetic classification test',
  latestUserPromptPrefix: null,
  messageCount: 1,
  hasTools: false,
  stream: false,
  providerHints: { provider: null, providerOptions: null },
};

const DECISION_MODEL = 'google/gemini-2.5-flash-lite';
const MANUAL_MODEL = 'typesafe/jev-1.13';
const LEGACY_MODEL = 'google/gemini-2.0-flash-lite';

const OLD_DECISION_PREDICATE = "blob10 != 'classify_only'";
const DECISION_PREDICATE = "if(blob10 = 'classify_only', 0, 1) = 1";

describe('classifier analytics decision population', () => {
  let engine: ReturnType<typeof createAnalyticsEngine>;
  let env: Env;

  beforeEach(() => {
    clearClassifierConfigCache();
    engine = createAnalyticsEngine();
    vi.stubGlobal('fetch', engine.fetch);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    env = {
      MANUAL_REQUEST_PROOF_SECRET: manualProofSecret,
      HYPERDRIVE: { connectionString: 'postgres://unused.test' },
      O11Y_CF_ACCOUNT_ID: 'test-account-id',
      AUTO_ROUTING_CLASSIFIER_METRICS_V2: { writeDataPoint: engine.store },
      AUTO_ROUTING_CONFIG: {
        get: vi.fn(async (key: string) => {
          if (key === 'manual_sample_rate') return '1';
          if (key === 'classifier_model') return MANUAL_MODEL;
          return null;
        }),
        getWithMetadata: vi.fn(async () => ({ value: null, metadata: null })),
      },
      BENCHMARK_SERVICE: { fetch: vi.fn(async () => new Response(null, { status: 404 })) },
    } as unknown as Env;
  });

  afterEach(() => {
    engine.db.close();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function classifyOnly(turn: 'success' | 'failure') {
    const app = new Hono<HonoEnv>();
    app.post('/classify', classifyOnlyHandler);
    const attemptSuffix = turn === 'success' ? '1' : '2';
    const usageId = `01900000-0000-7000-8000-00000000000${attemptSuffix}`;
    // Distinct sessions keep the second request from using the first result's cache entry.
    const payload = ManualClassifyPayloadSchema.parse({
      input: normalizedInput,
      userId: 'synthetic-user',
      organizationId: null,
      sessionId: `synthetic-session-${turn}`,
      machineId: null,
      clientRequestId: `synthetic-request-${turn}`,
      mode: null,
      userAgent: null,
      bodyBytes: 0,
      manualRequest: {
        requestClaim: (turn === 'success' ? 'A' : 'B').repeat(42) + 'A',
        firstUsageId: usageId,
        usageId,
        requestedModel: normalizedInput.requestedModel,
        stepKind: 'first_step',
        proof: 'A'.repeat(43),
      },
    });
    payload.manualRequest.proof = createHmac('sha256', manualProofSecret)
      .update(manualProofMessage(payload))
      .digest('base64url');
    const response = await app.request(
      'https://auto-routing.example.test/classify',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      },
      env,
      { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
    );
    expect(response.status).toBe(200);
    return response.json();
  }

  it('keeps the historic NULL witness that the != predicate drops', () => {
    const insert = engine.db.prepare(
      'INSERT INTO auto_routing_classifier_metrics_v2 (timestamp, _sample_interval, blob10) VALUES (?, 1, ?)'
    );
    for (const source of [null, '', 'decision', 'classify_only']) {
      insert.run('2026-01-01 00:00:00', source);
    }
    const kept = (predicate: string) =>
      engine.db
        .prepare(
          engine.translate(
            `SELECT blob10 FROM auto_routing_classifier_metrics_v2 WHERE ${predicate} ORDER BY blob10`
          )
        )
        .all()
        .map(row => row.blob10);

    expect(kept(OLD_DECISION_PREDICATE)).toEqual(['', 'decision']);
    expect(kept(DECISION_PREDICATE)).toEqual([null, '', 'decision']);
  });

  it('excludes successful and failed classify-only rows from every decision aggregate', async () => {
    // Rows written before the source blob existed: nine blobs, with blob10 read
    // as '' (documented) or as SQL NULL.
    engine.store(
      {
        indexes: [LEGACY_MODEL],
        blobs: [
          LEGACY_MODEL,
          'synthetic/requested-model',
          'classified',
          'debugging',
          'test_repair',
          'medium',
          'medium',
          'code_change',
          '1',
        ],
        doubles: [400, 0.003, 0.6, 0],
      },
      null
    );
    engine.store({
      indexes: [DECISION_MODEL],
      blobs: [
        DECISION_MODEL,
        'synthetic/requested-model',
        'classified',
        'implementation',
        'feature_development',
        'medium',
        'medium',
        'code_change',
        '1',
      ],
      doubles: [100, 0.001, 0.8, 0],
    });
    writeClassifierMetricsDataPoint(env, {
      source: 'decision',
      status: 'classified',
      classifierModel: DECISION_MODEL,
      requestedModel: 'synthetic/requested-model',
      classification: decisionClassification,
      classifierDurationMs: 300,
      classifierCostCredits: 0.001,
    });
    writeClassifierMetricsDataPoint(env, {
      source: 'decision',
      status: 'classified',
      classifierModel: DECISION_MODEL,
      requestedModel: 'synthetic/requested-model',
      classification: decisionClassification,
      classifierDurationMs: 5,
      classifierCostCredits: 0,
      cacheHit: true,
    });
    writeClassifierMetricsDataPoint(env, {
      source: 'decision',
      status: 'classifier_error:invalid_response',
      classifierModel: DECISION_MODEL,
      requestedModel: 'synthetic/requested-model',
      classifierDurationMs: 200,
      classifierCostCredits: 0.0005,
    });
    writeClassifierMetricsDataPoint(env, { source: 'decision', status: 'invalid_json' });

    classifyNormalizedInput.mockResolvedValueOnce({
      cost: 0.002,
      classifierModel: MANUAL_MODEL,
      classification: manualClassification,
    });
    await expect(classifyOnly('success')).resolves.toEqual({
      sampled: true,
      classification: manualClassification,
    });
    classifyNormalizedInput.mockRejectedValueOnce(
      new ClassifierRunError('invalid response', {
        cost: 0.004,
        classifierModel: MANUAL_MODEL,
        failureStage: 'invalid_response',
      })
    );
    await expect(classifyOnly('failure')).resolves.toEqual({ sampled: true, classification: null });

    const app = new Hono<HonoEnv>();
    app.get('/admin/classifier-analytics', classifierAnalyticsHandler);
    const response = await app.request(
      'https://auto-routing.example.test/admin/classifier-analytics?period=24h',
      {},
      env
    );
    expect(response.status).toBe(200);
    const analytics = (await response.json()) as AutoRoutingClassifierAnalyticsResponse;

    expect(
      engine.db
        .prepare(
          `SELECT blob10, COUNT(*) AS rows FROM auto_routing_classifier_metrics_v2
           GROUP BY blob10 ORDER BY blob10`
        )
        .all()
        .map(row => ({ ...row }))
    ).toEqual([
      { blob10: null, rows: 1 },
      { blob10: '', rows: 1 },
      { blob10: 'classify_only', rows: 2 },
      { blob10: 'decision', rows: 4 },
    ]);
    const decisionRows = (predicate: string) =>
      engine.db
        .prepare(
          engine.translate(
            `SELECT SUM(_sample_interval) AS requests FROM auto_routing_classifier_metrics_v2
             WHERE ${predicate}`
          )
        )
        .get()?.requests;
    expect(decisionRows(OLD_DECISION_PREDICATE)).toBe(5);
    expect(decisionRows(DECISION_PREDICATE)).toBe(6);

    expect(analytics.summary).toEqual({
      totalRequests: 6,
      classifiedRequests: 4,
      cachedRequests: 1,
      classifierErrors: 1,
      invalidRequests: 1,
      totalCostCredits: expect.closeTo(0.0055, 10),
      avgDurationMs: 250,
      p95DurationMs: 400,
    });
    expect(analytics.statusBreakdown).toHaveLength(3);
    expect(analytics.statusBreakdown).toEqual(
      expect.arrayContaining([
        { status: 'classified', requests: 4 },
        { status: 'classifier_error:invalid_response', requests: 1 },
        { status: 'invalid_json', requests: 1 },
      ])
    );
    expect(analytics.taskTypeBreakdown).toEqual([
      { taskType: 'implementation', requests: 3, avgConfidence: expect.closeTo(0.8, 10) },
      { taskType: 'debugging', requests: 1, avgConfidence: expect.closeTo(0.6, 10) },
    ]);
    expect(analytics.taskSubtypeBreakdown).toEqual([
      {
        taskType: 'implementation',
        subtaskType: 'feature_development',
        requests: 3,
        avgConfidence: expect.closeTo(0.8, 10),
      },
      {
        taskType: 'debugging',
        subtaskType: 'test_repair',
        requests: 1,
        avgConfidence: expect.closeTo(0.6, 10),
      },
    ]);
    expect(analytics.classifierModelBreakdown).toHaveLength(3);
    expect(analytics.classifierModelBreakdown).toEqual(
      expect.arrayContaining([
        { classifierModel: DECISION_MODEL, requests: 4 },
        { classifierModel: LEGACY_MODEL, requests: 1 },
        { classifierModel: 'unknown', requests: 1 },
      ])
    );

    // Classify-only rows remain separately queryable with failure subtype and cost.
    expect(
      engine.db
        .prepare(
          `SELECT blob1, blob3, blob4, double2 FROM auto_routing_classifier_metrics_v2
           WHERE blob10 = 'classify_only' ORDER BY blob3`
        )
        .all()
        .map(row => ({ ...row }))
    ).toEqual([
      { blob1: MANUAL_MODEL, blob3: 'classified', blob4: 'debugging', double2: 0.002 },
      {
        blob1: MANUAL_MODEL,
        blob3: 'classifier_error:invalid_response',
        blob4: '',
        double2: 0.004,
      },
    ]);
  });
});
