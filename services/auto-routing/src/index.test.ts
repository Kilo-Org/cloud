import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearClassifierConfigCache,
  getClassifierModel,
  SHADOW_ROUTING_TABLE_CONFIG_KEY,
} from './classifier-config';
import * as classifierConfig from './classifier-config';
import { clearRoutingTableCache } from './routing-table';
import { clearModelCapabilitiesCache } from './model-capabilities';
import type * as ModelCapabilitiesModule from './model-capabilities';
import { AutoRoutingDecisionCacheDO, clearClassificationHotCache } from './decision-cache';
import { clearAutoRoutingModeCacheForTest } from './routing-mode';
import { STS_ENV, stsBearer, stsJwks } from './test-support/sts-request-auth';

import { app } from './index';
import { ClassifierRunError, type ClassifierRunResult } from './model-classifier';
import type * as DbModule from '@kilocode/db';
import type * as DecisionEngineModule from './decision-engine';
import type * as ModelClassifierModule from './model-classifier';
import type {
  ClassifierOutput,
  AutoRoutingMode,
  MirrorPayload,
  NormalizedClassifierInput,
  RoutingTable,
} from '@kilocode/auto-routing-contracts';
import {
  CLASSIFIER_WINNER_KV_KEY,
  MAX_ROUTING_RECORD_CANDIDATES,
} from '@kilocode/auto-routing-contracts';
import { computeContentHashes, deriveConversationKey } from './conversation-identity';
import {
  toUsageRecordWireBody,
  UsageRecordRequestSchema,
  type UsageRecordRequest,
} from '@kilocode/usage-contracts';
import {
  buildClassifierUsage,
  writeClassifierUsage,
  type ClassifierCallKind,
} from './classifier-usage';

const classifyNormalizedInput = vi.hoisted(() => vi.fn());
const getWorkerDb = vi.hoisted(() => vi.fn());
const dbSelect = vi.hoisted(() => vi.fn());
const dbFrom = vi.hoisted(() => vi.fn());
const dbWhereCaps = vi.hoisted(() => vi.fn());
const getModelCapabilitiesMock = vi.hoisted(() => vi.fn());
const computeDecisionControl = vi.hoisted(() => ({ calls: 0, throwOnCall: 0 }));

vi.mock('./model-classifier', async importOriginal => {
  const actual = await importOriginal<typeof ModelClassifierModule>();
  return { ...actual, classifyNormalizedInput };
});

vi.mock('./decision-engine', async importOriginal => {
  const actual = await importOriginal<typeof DecisionEngineModule>();
  return {
    ...actual,
    computeDecision: (...args: Parameters<typeof actual.computeDecision>) => {
      computeDecisionControl.calls += 1;
      if (computeDecisionControl.calls === computeDecisionControl.throwOnCall) {
        throw new Error('decision computation failed');
      }
      return actual.computeDecision(...args);
    },
  };
});

vi.mock('./model-capabilities', async importOriginal => {
  const actual = await importOriginal<typeof ModelCapabilitiesModule>();
  getModelCapabilitiesMock.mockImplementation(actual.getModelCapabilities);
  return {
    ...actual,
    getModelCapabilities: (...args: Parameters<typeof actual.getModelCapabilities>) =>
      getModelCapabilitiesMock(...args),
  };
});

vi.mock('@kilocode/db', async importOriginal => {
  const actual = await importOriginal<typeof DbModule>();
  return { ...actual, getWorkerDb };
});

const writeDataPoint = vi.fn();
const configGet = vi.fn();
const configDelete = vi.fn();
const configPut = vi.fn();
const analyticsTokenGet = vi.fn();
const cacheReadConversationState = vi.fn();
const cacheRecordClassifierUsage = vi.fn();
const cachePutEntry = vi.fn();
const cachePutStickyDecision = vi.fn();
const cachePutConversationState = vi.fn();
const cacheIdFromName = vi.fn(() => 'cache-do-id');
const modeConfigIdFromName = vi.fn((name: string) => name);
const modeConfigGet = vi.fn();
const benchmarkFetch = vi.fn();
let regionalClassifierKey: string | undefined;
const originalFetch = globalThis.fetch;
const mockedFetch = vi.fn<typeof globalThis.fetch>();

const env = {
  ...STS_ENV,
  INTERNAL_API_SECRET_PROD: {
    get: async () => 'classifier-token',
  },
  KILO_WEB_API_BASE_URL: 'https://app.kilo.ai',
  AUTO_ROUTING_CONFIG: {
    get: configGet,
    getWithMetadata: async (key: string | string[]) => {
      if (Array.isArray(key)) {
        const out = new Map<string, { value: string | null; metadata: null }>();
        for (const entryKey of key) {
          out.set(entryKey, { value: await configGet(entryKey), metadata: null });
        }
        return out;
      }
      return {
        value: await configGet(key),
        metadata: null,
      };
    },
    delete: configDelete,
    put: configPut,
  },
  BENCHMARK_SERVICE: {
    fetch: benchmarkFetch,
  },
  AUTO_ROUTING_CLASSIFIER_METRICS_V2: {
    writeDataPoint,
  },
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
  AUTO_ROUTING_MODE_CONFIG: {
    idFromName: modeConfigIdFromName,
    get: modeConfigGet,
  },
  O11Y_CF_ACCOUNT_ID: 'test-account-id',
  O11Y_CF_AE_API_TOKEN: {
    get: analyticsTokenGet,
  },
  // A fresh binding per read keeps the client's bundle cache out of these tests, so the secret
  // mocks reset in `beforeEach` take effect. A rejected analytics token arrives as a missing
  // name, which fails the read at once instead of waiting out the client's first-load window.
  get STS() {
    return {
      async getBundle() {
        const analyticsToken = await analyticsTokenGet().then(
          (value: string) => value,
          () => undefined
        );
        return {
          status: 'ok' as const,
          workload: 'auto-routing',
          environment: 'production' as const,
          etag: '"auto-routing-fixture"',
          stale: false,
          fetchedAt: '2026-12-02T00:00:00.000Z',
          secrets: {
            INTERNAL_API_SECRET: { value: 'classifier-token', version: 1 },
            ...(analyticsToken === undefined
              ? {}
              : { O11Y_CF_AE_API_TOKEN: { value: analyticsToken, version: 1 } }),
            ...(regionalClassifierKey === undefined
              ? {}
              : {
                  AI_GATEWAY_PROVIDER_API_KEY: {
                    value: regionalClassifierKey,
                    version: 1,
                  },
                }),
          },
          missing: analyticsToken === undefined ? ['O11Y_CF_AE_API_TOKEN'] : [],
        };
      },
      // The production deployment pins STS on the outbound web and benchmark senders, so the
      // suite's fixture issues each requested token instead of relying on the shared secret.
      async mintTokens(request: { tokens: { audience: string; scope: string }[] }) {
        return {
          status: 'ok' as const,
          tokens: request.tokens.map(({ audience, scope }) => ({
            status: 'issued' as const,
            audience,
            scope,
            token: `sts-${scope}`,
            jti: `jti-${scope}`,
            expiresAt: Math.floor(Date.now() / 1000) + 300,
          })),
        };
      },
    };
  },
  HYPERDRIVE: {
    connectionString: 'postgres://worker',
  },
};

const mockClassification = {
  taskType: 'implementation',
  subtaskType: 'feature_development',
  contextComplexity: 'medium',
  reasoningComplexity: 'medium',
  riskLevel: 'low',
  executionMode: 'code_change',
  requiresTools: true,
  confidence: 0.82,
};

const mockClassifierResult = {
  cost: 0.00000123,
  classifierModel: 'google/gemini-2.5-flash-lite',
  classification: mockClassification,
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

const benchmarkRoutingTable = {
  version: 'bench-run-1',
  generatedAt: '2026-06-12T00:00:00.000Z',
  minAccuracy: 0.7,
  switchCostFactor: 3,
  bestAccuracySwitchThreshold: 0.05,
  source: 'benchmark',
  routes: {
    'implementation/feature_development': [
      {
        model: 'google/gemini-2.5-flash-lite',
        accuracy: 0.9,
        avgCostUsd: 0.002,
        meetsThreshold: true,
        reasoningEffort: null,
      },
      {
        model: 'google/gemini-2.5-flash',
        accuracy: 0.85,
        avgCostUsd: 0.002,
        meetsThreshold: true,
        reasoningEffort: null,
      },
      // The planning route's model also qualifies for implementation, within the 3x
      // switch-cost factor of the fresh pick (0.002 * 3 >= 0.005): a session
      // moving routes stays on it.
      {
        model: 'anthropic/claude-sonnet-4.6',
        accuracy: 0.8,
        avgCostUsd: 0.005,
        meetsThreshold: true,
        reasoningEffort: null,
      },
    ],
    'planning_design/system_design': [
      {
        model: 'anthropic/claude-sonnet-4.6',
        accuracy: 0.8,
        avgCostUsd: 0.01,
        meetsThreshold: true,
        reasoningEffort: null,
      },
    ],
  },
};

function mirrorPayload(overrides: Record<string, unknown> = {}): MirrorPayload {
  return {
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
  };
}

type TestConversationState = {
  classification: { value: unknown; storedAt: number } | null;
  sticky: unknown;
};

function conversationState(
  classification: unknown = null,
  sticky: unknown = null
): TestConversationState {
  return {
    classification:
      classification === null ? null : { value: classification, storedAt: Date.now() },
    sticky,
  };
}

const backgroundTasks: Promise<unknown>[] = [];

async function drainBackgroundTasks() {
  while (backgroundTasks.length > 0) {
    await Promise.all(backgroundTasks.splice(0));
  }
}

function mockStoredConversation() {
  const store = new Map<string, unknown>();
  let stickyGeneration = 0;
  cacheReadConversationState.mockImplementation(async (key: string | null) =>
    conversationState(key === null ? null : (store.get(key) ?? null), store.get('sticky') ?? null)
  );
  cachePutStickyDecision.mockImplementation(async (value: unknown, writeGeneration: number) => {
    if (writeGeneration < stickyGeneration) return;
    stickyGeneration = writeGeneration;
    await cachePutEntry('sticky', value);
  });
  cachePutEntry.mockImplementation(async (key: string, value: unknown) => {
    store.set(key, value);
  });
  cachePutConversationState.mockImplementation(
    async (
      key: string,
      value: unknown,
      sticky: unknown,
      writeGeneration: number,
      usage?: UsageRecordRequest | string
    ) => {
      await cachePutEntry(key, value);
      if (sticky) await cachePutStickyDecision(sticky, writeGeneration);
      if (usage && typeof usage !== 'string') {
        await writeClassifierUsage(env as unknown as Env, usage);
        return true;
      }
      return false;
    }
  );
  return store;
}

// Node-environment tests have no workers ExecutionContext; Hono accepts a
// substitute so handler code can use c.executionCtx.waitUntil directly.
const executionCtx = {
  waitUntil: (promise: Promise<unknown>) => {
    backgroundTasks.push(promise);
  },
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

/**
 * Route behavior tests sign in as the production sender: a governed route reached with the
 * legacy sentinel gets a valid STS token instead. Admission itself is covered by `auth.test.ts`;
 * every other header is left alone, so the refusal tests keep refusing.
 */
async function request(path: string, init: RequestInit = {}) {
  return send('https://auto-routing.example.com', path, init);
}

function localRequest(path: string, init: RequestInit = {}) {
  return send('http://localhost:8810', path, init);
}

async function send(origin: string, path: string, init: RequestInit) {
  const headers = new Headers(init.headers);
  if (headers.get('authorization') === 'Bearer classifier-token') {
    const token = await stsBearer(init.method ?? 'GET', new URL(path, 'https://x').pathname);
    if (token !== undefined) headers.set('authorization', `Bearer ${token}`);
  }
  return app.request(`${origin}${path}`, { ...init, headers }, env, executionCtx);
}

function decideRequest(payload: unknown) {
  return request('/decide', {
    method: 'POST',
    headers: {
      authorization: 'Bearer classifier-token',
      'content-type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
}

function previewRequest(payload: unknown, authorization = 'Bearer classifier-token') {
  return request('/preview', {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

function previewPayload(router: 'efficient' | 'frontier') {
  return {
    input: {
      apiKind: 'chat_completions',
      requestedModel: `kilo-auto/${router}`,
      systemPromptPrefix: null,
      userPromptPrefix: 'Add a draft routing preview.',
      latestUserPromptPrefix: null,
      messageCount: 1,
      hasTools: false,
      stream: false,
      providerHints: { provider: null, providerOptions: null },
    },
    router,
    userId: 'user-1',
    organizationId: null,
  };
}

/** The counter's test seam; the Worker test pool shares `globalThis` with the module under test. */
const OBSERVATION_SEAM = '__KILO_INTERNAL_AUTH_OBSERVATION__';
const testGlobals = globalThis as unknown as Record<string, unknown>;

/**
 * The decision log lines of a spy, without the item-9 `kilo_internal_auth` line that the same
 * accepted request also writes. Asserting on this keeps the suite independent of minute boundaries.
 */
function decisionLogs(log: { mock: { calls: unknown[][] } }): Record<string, unknown>[] {
  return log.mock.calls
    .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
    .filter(line => line.event !== 'kilo_internal_auth');
}

describe('auto routing worker', () => {
  beforeEach(async () => {
    // This suite asserts the exact decision log lines; the item-9 counter has its own suite
    // (packages/worker-utils/src/internal-auth-observation.test.ts).
    process.env.INTERNAL_AUTH_OBSERVATION_ENABLED = 'false';
    testGlobals[OBSERVATION_SEAM] = false;
    regionalClassifierKey = undefined;
    clearClassifierConfigCache();
    clearRoutingTableCache();
    clearModelCapabilitiesCache();
    clearClassificationHotCache();
    clearAutoRoutingModeCacheForTest();
    backgroundTasks.length = 0;
    computeDecisionControl.calls = 0;
    computeDecisionControl.throwOnCall = 0;
    const actualCaps =
      await vi.importActual<typeof ModelCapabilitiesModule>('./model-capabilities');
    getModelCapabilitiesMock.mockReset();
    getModelCapabilitiesMock.mockImplementation(actualCaps.getModelCapabilities);
    classifyNormalizedInput.mockReset();
    classifyNormalizedInput.mockResolvedValue(mockClassifierResult);
    getWorkerDb.mockReset();
    getWorkerDb.mockReturnValue({ select: dbSelect });
    dbSelect.mockReset();
    dbSelect.mockReturnValue({ from: dbFrom });
    dbFrom.mockReset();
    dbFrom.mockReturnValue({ where: dbWhereCaps });
    dbWhereCaps.mockReset();
    dbWhereCaps.mockResolvedValue([]);
    writeDataPoint.mockReset();
    configGet.mockReset();
    // Real KV returns null for missing keys; an undefined here would send the
    // routing-table loader down the JSON.parse-throw path instead.
    configGet.mockResolvedValue(null);
    configDelete.mockReset();
    configDelete.mockResolvedValue(undefined);
    configPut.mockReset();
    configPut.mockResolvedValue(undefined);
    modeConfigIdFromName.mockReset();
    modeConfigIdFromName.mockImplementation((name: string) => name);
    modeConfigGet.mockReset();
    modeConfigGet.mockImplementation(() => ({
      getMode: vi.fn(async () => null),
      readStoredSettings: vi.fn(async () => ({ mode: null, pool: null })),
    }));
    benchmarkFetch.mockReset();
    benchmarkFetch.mockImplementation(async (url: string) => {
      if (String(url).includes('/admin/classifier-winner')) {
        return { ok: true, status: 200, json: async () => ({ winner: null }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          table: benchmarkRoutingTable,
          publishedAt: benchmarkRoutingTable.generatedAt,
        }),
      };
    });
    analyticsTokenGet.mockReset();
    analyticsTokenGet.mockResolvedValue('analytics-token');
    cacheReadConversationState.mockReset();
    cacheReadConversationState.mockResolvedValue(conversationState());
    cacheRecordClassifierUsage.mockReset();
    cacheRecordClassifierUsage.mockImplementation((usage: UsageRecordRequest) =>
      writeClassifierUsage(env as unknown as Env, usage)
    );
    cachePutEntry.mockReset();
    cachePutEntry.mockResolvedValue(undefined);
    cachePutStickyDecision.mockReset();
    cachePutStickyDecision.mockImplementation(async (value: unknown) =>
      cachePutEntry('sticky', value)
    );
    cachePutConversationState.mockReset();
    cachePutConversationState.mockImplementation(
      async (
        key: string,
        value: unknown,
        sticky: unknown,
        writeGeneration: number,
        usage?: UsageRecordRequest | string
      ) => {
        await cachePutEntry(key, value);
        if (sticky) await cachePutStickyDecision(sticky, writeGeneration);
        if (usage && typeof usage !== 'string') {
          await writeClassifierUsage(env as unknown as Env, usage);
          return true;
        }
        return false;
      }
    );
    mockedFetch.mockReset();
    mockedFetch.mockImplementation(async (_url, init) => {
      const body = init?.body;
      if (typeof body !== 'string') throw new Error('Expected serialized usage body');
      const usage = UsageRecordRequestSchema.parse(JSON.parse(body));
      return Response.json({
        status: 'recorded',
        result: {
          usageId: usage.core.id,
          createdAt: usage.core.created_at,
          newMicrodollarsUsed: usage.core.cost,
        },
      });
    });
    globalThis.fetch = async (input, init) => (await stsJwks(input)) ?? mockedFetch(input, init);
  });

  afterEach(async () => {
    await drainBackgroundTasks();
    globalThis.fetch = originalFetch;
    delete process.env.INTERNAL_AUTH_OBSERVATION_ENABLED;
    delete testGlobals[OBSERVATION_SEAM];
    vi.restoreAllMocks();
  });

  describe('draft routing preview', () => {
    it('passes the organization data-collection policy to the classifier', async () => {
      const payload = previewPayload('efficient');
      const classifierProvider = { data_collection: 'deny' };
      const response = await previewRequest({ ...payload, classifierProvider });

      expect(response.status).toBe(200);
      expect(classifyNormalizedInput).toHaveBeenCalledWith(
        env,
        payload.input,
        expect.any(String),
        executionCtx,
        classifierProvider,
        expect.any(Number)
      );
    });

    it('sends no draft to a classifier the policy does not allow', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const response = await previewRequest({
        ...previewPayload('efficient'),
        allowedClassifiers: {},
      });

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({ error: 'classifier_not_allowed' });
      expect(classifyNormalizedInput).not.toHaveBeenCalled();
    });

    it('adds the actual classifier cost to the durable Bouncer usage event', async () => {
      const bouncerSpendWatch = {
        requestId: '00000000-0000-4000-8000-000000000001',
        occurredAt: '2026-12-01T00:00:00.000Z',
        accountId: 'user:user-1',
        apiKind: 'systemone',
        inputTokens: 0,
        outputTokens: 0,
        clientAttributed: true,
        hasTools: false,
        requestedLogprobs: false,
      };
      const response = await previewRequest({ ...previewPayload('efficient'), bouncerSpendWatch });

      expect(response.status).toBe(200);
      expect(await response.json()).not.toHaveProperty('bouncerSpendWatch');
      await drainBackgroundTasks();
      expect(cacheRecordClassifierUsage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          bouncer_usage_event: {
            request_id: bouncerSpendWatch.requestId,
            payload: { ...bouncerSpendWatch, costMicrodollars: 1 },
          },
        })
      );
    });

    it.each([
      [
        'valid traceparent and tracestate',
        {
          traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
          tracestate: 'congo=t61rcWkgMzE',
        },
        {
          traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
          tracestate: 'congo=t61rcWkgMzE',
        },
      ],
      [
        'a malformed tracestate with a valid traceparent',
        {
          traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
          tracestate: 'x'.repeat(513),
        },
        {
          traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
        },
      ],
      [
        'a malformed traceparent with a valid tracestate',
        {
          traceparent: 'ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
          tracestate: 'congo=t61rcWkgMzE',
        },
        {},
      ],
    ])(
      'propagates validated inbound trace context on outbound hops with %s',
      async (_name: string, inbound: Record<string, string>, expected: Record<string, string>) => {
        const response = await request('/preview', {
          method: 'POST',
          headers: {
            authorization: 'Bearer classifier-token',
            'content-type': 'application/json',
            ...inbound,
          },
          body: JSON.stringify(previewPayload('efficient')),
        });

        expect(response.status).toBe(200);
        expect(benchmarkFetch).toHaveBeenCalled();
        for (const [, init] of benchmarkFetch.mock.calls) {
          const headers = new Headers(init?.headers);
          expect(headers.get('traceparent')).toBe(expected.traceparent ?? null);
          expect(headers.get('tracestate')).toBe(expected.tracestate ?? null);
        }
      }
    );

    it.each(['efficient', 'frontier'] as const)(
      'uses the %s routing table without affecting the next live pick',
      async router => {
        const model = 'google/gemini-2.5-flash-lite';
        const incumbent = 'anthropic/claude-sonnet-4.6';
        const store = mockStoredConversation();
        store.set('sticky', {
          model: incumbent,
          variant: null,
          routeKey: 'implementation/feature_development',
        });

        const response = await previewRequest(previewPayload(router));

        expect(response.status).toBe(200);
        expect(benchmarkFetch).toHaveBeenCalledWith(
          `https://auto-routing-benchmark/admin/routing-table${router === 'frontier' ? '?router=frontier' : ''}`,
          expect.anything()
        );
        expect(await response.json()).toEqual({
          model,
          predictedVariant: null,
          taskType: 'implementation',
          subtaskType: 'feature_development',
          classifierAttributes: {
            contextComplexity: 'medium',
            reasoningComplexity: 'medium',
            riskLevel: 'low',
            executionMode: 'code_change',
            requiresTools: true,
          },
          comparisonContext: {
            tableVersion: benchmarkRoutingTable.version,
            tableGeneratedAt: benchmarkRoutingTable.generatedAt,
            minAccuracy: benchmarkRoutingTable.minAccuracy,
            eligibleCandidates: [
              { model, variant: null, accuracy: 0.9, avgCostUsd: 0.002, benchmarkRuns: null },
              {
                model: 'google/gemini-2.5-flash',
                variant: null,
                accuracy: 0.85,
                avgCostUsd: 0.002,
                benchmarkRuns: null,
              },
              {
                model: incumbent,
                variant: null,
                accuracy: 0.8,
                avgCostUsd: 0.005,
                benchmarkRuns: null,
              },
            ],
            currentModel: null,
          },
        });
        await drainBackgroundTasks();
        expect(classifyNormalizedInput).toHaveBeenCalledTimes(1);
        expect(cacheReadConversationState).not.toHaveBeenCalled();
        expect(cachePutEntry).not.toHaveBeenCalled();
        expect(cachePutStickyDecision).not.toHaveBeenCalled();
        expect(cacheRecordClassifierUsage).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            core: expect.objectContaining({
              model: 'auto-routing/classifier',
              requested_model: `kilo-auto/${router}`,
              kilo_user_id: 'user-1',
              cost: 1,
            }),
            metadata: expect.objectContaining({ session_id: null }),
          })
        );
        expect(cacheIdFromName).toHaveBeenLastCalledWith(`${router}:preview:user-1`);
        expect(mockedFetch).toHaveBeenCalledTimes(1);

        const live = await decideRequest(mirrorPayload({ router }));
        expect(live.status).toBe(200);
        expect(await live.json()).toMatchObject({ decision: { model: incumbent } });
      }
    );

    it('keeps available classification when there is no model for the draft', async () => {
      classifyNormalizedInput.mockResolvedValueOnce({
        ...mockClassifierResult,
        classification: {
          ...mockClassification,
          taskType: 'planning_design',
          subtaskType: 'technical_planning',
        },
      });

      const response = await previewRequest(previewPayload('efficient'));

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        model: null,
        taskType: 'planning_design',
        subtaskType: 'technical_planning',
        comparisonContext: {
          tableVersion: benchmarkRoutingTable.version,
          minAccuracy: benchmarkRoutingTable.minAccuracy,
          eligibleCandidates: [],
          currentModel: null,
        },
      });
    });

    it('sends the numbers it has for the current model the gateway verified', async () => {
      const current = { model: 'anthropic/claude-sonnet-4.6', variant: null };
      const response = await previewRequest({
        ...previewPayload('efficient'),
        currentModel: current,
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        comparisonContext: { currentModel: { ...current, accuracy: 0.8, avgCostUsd: 0.005 } },
      });

      for (const [currentModel, routingPolicy] of [
        [{ model: 'vendor/unmeasured', variant: null }, undefined],
        [{ ...current, variant: 'high' }, undefined],
        [current, { deniedModelIds: [current.model] }],
      ] as const) {
        const other = await previewRequest({
          ...previewPayload('efficient'),
          currentModel,
          ...(routingPolicy && { routingPolicy }),
        });
        expect(await other.json()).toMatchObject({ comparisonContext: { currentModel: null } });
      }
    });

    it("sends each pair's graded run count, including the current model's", async () => {
      const [first, second, third] =
        benchmarkRoutingTable.routes['implementation/feature_development'];
      const table = {
        ...benchmarkRoutingTable,
        routes: {
          'implementation/feature_development': [
            { ...first, cases: 0 },
            { ...second, cases: 36 },
            third,
          ],
        },
      };
      configGet.mockImplementation(async (key: string) =>
        key === 'routing_table_v1' ? JSON.stringify(table) : null
      );

      const response = await previewRequest({
        ...previewPayload('efficient'),
        currentModel: { model: second.model, variant: null },
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        comparisonContext: {
          tableGeneratedAt: table.generatedAt,
          eligibleCandidates: [
            { model: first.model, benchmarkRuns: 0 },
            { model: second.model, benchmarkRuns: 36 },
            { model: third.model, benchmarkRuns: null },
          ],
          currentModel: { model: second.model, benchmarkRuns: 36 },
        },
      });
    });

    it('sends no numbers for a pair the route measures more than once', async () => {
      const [first, ...rest] = benchmarkRoutingTable.routes['implementation/feature_development'];
      const table = {
        ...benchmarkRoutingTable,
        routes: {
          'implementation/feature_development': [
            first,
            ...rest,
            { ...first, accuracy: 0.95, avgCostUsd: 0.5, cases: 12 },
          ],
        },
      };
      configGet.mockImplementation(async (key: string) =>
        key === 'routing_table_v1' ? JSON.stringify(table) : null
      );

      const response = await previewRequest({
        ...previewPayload('efficient'),
        currentModel: { model: first.model, variant: null },
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        comparisonContext: {
          currentModel: null,
          eligibleCandidates: expect.arrayContaining([
            {
              model: first.model,
              variant: null,
              accuracy: null,
              avgCostUsd: null,
              benchmarkRuns: null,
            },
          ]),
        },
      });
    });

    it('includes the chosen legacy variant in the capped list of eligible pairs', async () => {
      const prefix = Array.from({ length: MAX_ROUTING_RECORD_CANDIDATES }, (_, index) => ({
        model: `fixture/model-${index}`,
        variant: 'fast',
        accuracy: 0.8,
        avgCostUsd: 0.002,
        meetsThreshold: true,
      }));
      const winner = {
        model: 'fixture/accurate',
        reasoningEffort: 'high',
        accuracy: 0.99,
        avgCostUsd: 0.005,
        meetsThreshold: true,
      };
      const denied = { ...winner, model: 'fixture/denied', accuracy: 1 };
      const table = {
        ...benchmarkRoutingTable,
        routes: { 'implementation/feature_development': [denied, ...prefix, winner] },
      };
      configGet.mockImplementation(async (key: string) =>
        key === 'routing_table_v1' ? JSON.stringify(table) : null
      );
      modeConfigGet.mockImplementation(() => ({ getMode: async () => 'best_accuracy' }));

      const response = await previewRequest({
        ...previewPayload('efficient'),
        routingPolicy: { deniedModelIds: [denied.model] },
      });

      expect(response.status).toBe(200);
      const eligibleCandidates = prefix
        .slice(0, -1)
        .map(({ model, variant }) => ({ model, variant }));
      expect(await response.json()).toMatchObject({
        model: winner.model,
        predictedVariant: 'high',
        comparisonContext: {
          tableVersion: table.version,
          eligibleCandidates: [
            ...eligibleCandidates.map(pair => ({ ...pair, accuracy: 0.8, avgCostUsd: 0.002 })),
            { model: winner.model, variant: 'high', accuracy: 0.99, avgCostUsd: 0.005 },
          ],
        },
      });
    });

    it('rejects a request with session state or an unselected strategy', async () => {
      const { router: _router, ...missingRouter } = previewPayload('efficient');
      for (const payload of [
        { ...previewPayload('efficient'), sessionId: 'task-123' },
        missingRouter,
      ]) {
        const response = await previewRequest(payload);
        expect(response.status).toBe(400);
      }
      expect(classifyNormalizedInput).not.toHaveBeenCalled();
    });

    it('returns unavailable without running the classifier when the table is missing', async () => {
      benchmarkFetch.mockImplementation(async (url: string) =>
        Response.json(url.includes('/admin/classifier-winner') ? { winner: null } : { table: null })
      );

      const response = await previewRequest(previewPayload('efficient'));

      expect(response.status).toBe(503);
      expect(classifyNormalizedInput).not.toHaveBeenCalled();
    });

    it('returns an unavailable error without including classifier failure details', async () => {
      classifyNormalizedInput.mockRejectedValueOnce(new Error('classifier service failure'));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const response = await previewRequest(previewPayload('efficient'));

      expect(response.status).toBe(503);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({ error: 'Routing preview unavailable' });
      expect(warn).toHaveBeenCalledWith('auto_routing_preview_failed', {
        reason: 'classifier_error:unexpected_error',
      });
      expect(cachePutEntry).not.toHaveBeenCalled();
      expect(cacheRecordClassifierUsage).not.toHaveBeenCalled();
      expect(mockedFetch).not.toHaveBeenCalled();
    });

    it('refuses an unauthorized preview before running the classifier', async () => {
      const response = await previewRequest(previewPayload('efficient'), 'Bearer invalid');

      expect(response.status).toBe(401);
      expect(classifyNormalizedInput).not.toHaveBeenCalled();
    });
  });

  describe.each([false, true])('shadow routing (cacheHit=%s)', cacheHit => {
    it.each(['model', 'variant', 'same', 'no_route'])(
      'logs a %s shadow while preserving the response, writes, and billing',
      async change => {
        let shadow: unknown = null;
        configGet.mockImplementation(async (key: string) => {
          if (key === 'routing_table_v1') return JSON.stringify(benchmarkRoutingTable);
          if (key === 'decision_log_sample_rate') return '1';
          if (key === SHADOW_ROUTING_TABLE_CONFIG_KEY) {
            return shadow === null ? null : JSON.stringify(shadow);
          }
          return null;
        });
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        if (cacheHit) {
          cacheReadConversationState.mockResolvedValueOnce(conversationState(mockClassification));
        }
        const baseline = await (await decideRequest(mirrorPayload())).json();
        await drainBackgroundTasks();
        const baselineCalls = {
          reads: cacheReadConversationState.mock.calls.length,
          writes: cachePutEntry.mock.calls.length,
          classifier: classifyNormalizedInput.mock.calls.length,
          billing: cacheRecordClassifierUsage.mock.calls.length,
          origin: benchmarkFetch.mock.calls.length,
          metrics: writeDataPoint.mock.calls.length,
        };
        const model = change === 'model' ? 'fixture/shadow' : 'google/gemini-2.5-flash-lite';
        const variant = change === 'variant' ? 'reasoning' : null;
        shadow = {
          ...benchmarkRoutingTable,
          version: 'shadow-fixture',
          routes:
            change === 'no_route'
              ? {}
              : {
                  'implementation/feature_development': [
                    { model, variant, accuracy: 1, avgCostUsd: 0.001, meetsThreshold: true },
                  ],
                },
        };
        clearClassifierConfigCache();
        log.mockClear();
        cacheReadConversationState.mockClear();
        cachePutEntry.mockClear();
        classifyNormalizedInput.mockClear();
        cacheRecordClassifierUsage.mockClear();
        benchmarkFetch.mockClear();
        writeDataPoint.mockClear();
        configPut.mockClear();
        if (cacheHit) {
          cacheReadConversationState.mockResolvedValueOnce(conversationState(mockClassification));
        }

        const response = await decideRequest(mirrorPayload());
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual(baseline);
        await drainBackgroundTasks();
        expect(cacheReadConversationState).toHaveBeenCalledTimes(baselineCalls.reads);
        expect(cachePutEntry).toHaveBeenCalledTimes(baselineCalls.writes);
        expect(classifyNormalizedInput).toHaveBeenCalledTimes(baselineCalls.classifier);
        expect(cacheRecordClassifierUsage).toHaveBeenCalledTimes(baselineCalls.billing);
        expect(benchmarkFetch).toHaveBeenCalledTimes(baselineCalls.origin);
        expect(writeDataPoint).toHaveBeenCalledTimes(baselineCalls.metrics);
        expect(configPut).not.toHaveBeenCalled();
        expect(decisionLogs(log)).toHaveLength(1);
        expect(decisionLogs(log)[0]).toMatchObject({
          event: 'auto_routing_decision',
          decidedModel: 'google/gemini-2.5-flash-lite',
          shadowModel: change === 'no_route' ? null : model,
          shadowVariant: variant,
          shadowDiffers: change !== 'same',
        });
        expect(
          cachePutEntry.mock.calls.every(call => !JSON.stringify(call).includes('fixture/shadow'))
        ).toBe(true);
      }
    );

    it('swallows a shadow computation error without changing the response or stored decision', async () => {
      configGet.mockImplementation(async (key: string) => {
        if (key === 'routing_table_v1') return JSON.stringify(benchmarkRoutingTable);
        if (key === 'decision_log_sample_rate') return '1';
        return null;
      });
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const brokenTable: RoutingTable = {
        ...benchmarkRoutingTable,
        source: 'benchmark',
        get routes(): RoutingTable['routes'] {
          throw new Error('shadow computation failed');
        },
      };
      vi.spyOn(classifierConfig, 'getShadowRoutingTable').mockResolvedValue(brokenTable);
      if (cacheHit) {
        cacheReadConversationState.mockResolvedValueOnce(conversationState(mockClassification));
      }
      const response = await decideRequest(mirrorPayload());
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        cost: 0,
        decision: { model: 'google/gemini-2.5-flash-lite', tableVersion: 'bench-run-1' },
      });
      await drainBackgroundTasks();
      expect(cacheReadConversationState).toHaveBeenCalledTimes(1);
      expect(cachePutEntry).toHaveBeenCalledTimes(cacheHit ? 1 : 2);
      expect(cacheRecordClassifierUsage).not.toHaveBeenCalled();
      expect(configPut).not.toHaveBeenCalled();
      expect(decisionLogs(log)).toHaveLength(1);
      expect(decisionLogs(log)[0]).not.toHaveProperty('shadowDiffers');
    });

    it.each(['absent', 'invalid', 'read_error'])(
      'ignores %s shadow config without affecting the response',
      async failure => {
        configGet.mockImplementation(async (key: string) => {
          if (key === 'routing_table_v1') return JSON.stringify(benchmarkRoutingTable);
          if (key === 'decision_log_sample_rate') return '1';
          if (key === SHADOW_ROUTING_TABLE_CONFIG_KEY) {
            if (failure === 'read_error') throw new Error('shadow KV unavailable');
            if (failure === 'invalid') return '{';
          }
          return null;
        });
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        if (cacheHit) {
          cacheReadConversationState.mockResolvedValueOnce(conversationState(mockClassification));
        }
        const response = await decideRequest(mirrorPayload());
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          cost: 0,
          decision: { model: 'google/gemini-2.5-flash-lite', tableVersion: 'bench-run-1' },
        });
        await drainBackgroundTasks();
        expect(classifyNormalizedInput).toHaveBeenCalledTimes(cacheHit ? 0 : 1);
        expect(cacheReadConversationState).toHaveBeenCalledTimes(1);
        expect(cachePutEntry).toHaveBeenCalledTimes(cacheHit ? 1 : 2);
        expect(cacheRecordClassifierUsage).not.toHaveBeenCalled();
        expect(configPut).not.toHaveBeenCalled();
        expect(log).toHaveBeenCalledTimes(1);
        expect(JSON.parse(String(log.mock.calls[0]?.[0]))).not.toHaveProperty('shadowDiffers');
      }
    );
  });

  it('defaults /decide to the efficient table and cache namespace', async () => {
    const response = await decideRequest(mirrorPayload());
    expect(response.status).toBe(200);
    expect(configGet).toHaveBeenCalledWith('routing_table_v1');
    expect(cacheIdFromName).toHaveBeenCalledWith('efficient:user:user-1:task:task-123');
  });

  it('reads the frontier table and state', async () => {
    const frontierTable = {
      ...benchmarkRoutingTable,
      version: 'frontier-table',
      routes: {
        'implementation/feature_development': [
          {
            model: 'anthropic/claude-opus-4.6',
            accuracy: 0.95,
            avgCostUsd: 0.01,
            meetsThreshold: true,
            reasoningEffort: null,
          },
        ],
      },
    };
    configGet.mockImplementation(async (key: string) => {
      if (key === 'routing_table_frontier_v1') return JSON.stringify(frontierTable);
      if (key === SHADOW_ROUTING_TABLE_CONFIG_KEY) return JSON.stringify(benchmarkRoutingTable);
      if (key === 'decision_log_sample_rate') return '1';
      return null;
    });
    dbWhereCaps.mockResolvedValue([
      {
        openrouterId: 'anthropic/claude-opus-4.6',
        inputModalities: ['image', 'file'],
        contextLength: 200_000,
        isActive: true,
      },
    ]);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const response = await decideRequest(
      mirrorPayload({
        router: 'frontier',
        constraints: { requiredInputModalities: ['image', 'file'] },
      })
    );
    await expect(response.json()).resolves.toMatchObject({
      decision: {
        model: 'anthropic/claude-opus-4.6',
        tableVersion: 'frontier-table',
        routing: { labelSource: 'fresh', switched: null },
      },
    });
    await drainBackgroundTasks();
    const decisionLogs = log.mock.calls
      .map(([value]) => value)
      .filter((value): value is string => typeof value === 'string' && value.startsWith('{'))
      .map(value => JSON.parse(value))
      .filter(value => value.event === 'auto_routing_decision');
    expect(decisionLogs).toHaveLength(1);
    expect(decisionLogs[0]).not.toHaveProperty('shadowDiffers');
    expect(getModelCapabilitiesMock).toHaveBeenCalledWith(
      env,
      expect.objectContaining({ router: 'frontier' })
    );
    expect(cacheIdFromName).toHaveBeenCalledWith('frontier:user:user-1:task:task-123');
    expect(cacheReadConversationState).toHaveBeenCalledWith(expect.stringMatching(/^frontier:/));
    expect(configGet).not.toHaveBeenCalledWith('routing_table_v1');
    expect(configGet).not.toHaveBeenCalledWith(SHADOW_ROUTING_TABLE_CONFIG_KEY);
    expect(modeConfigIdFromName).toHaveBeenCalledWith('user:user-1');
  });

  it('returns no frontier decision when only the efficient table exists', async () => {
    configGet.mockImplementation(async (key: string) =>
      key === 'routing_table_v1' ? JSON.stringify(benchmarkRoutingTable) : null
    );
    benchmarkFetch.mockImplementation(async () =>
      Response.json({ table: null, publishedAt: null, winner: null })
    );
    const response = await decideRequest(mirrorPayload({ router: 'frontier' }));
    await expect(response.json()).resolves.toMatchObject({ decision: null });
    expect(benchmarkFetch).toHaveBeenCalledWith(
      'https://auto-routing-benchmark/admin/routing-table?router=frontier',
      expect.anything()
    );
  });

  it('rejects unknown router identifiers', async () => {
    const response = await decideRequest(mirrorPayload({ router: 'invalid' }));
    expect(response.status).toBe(400);
    expect(classifyNormalizedInput).not.toHaveBeenCalled();
  });
  describe.each([false, true])('classifier overlap (cached=%s)', cacheHit => {
    it.each(['capabilities', 'routing-table', 'mode'])(
      'prepares classification while %s is pending',
      async slowHop => {
        const blocked = Promise.withResolvers<void>();
        const getMode = vi.fn(async () => {
          if (slowHop === 'mode') await blocked.promise;
          return null;
        });
        modeConfigGet.mockImplementation(() => ({ getMode }));
        getModelCapabilitiesMock.mockImplementation(async () => {
          if (slowHop === 'capabilities') await blocked.promise;
          return new Map();
        });
        benchmarkFetch.mockImplementation(async (url: string) => {
          if (String(url).includes('/admin/classifier-winner')) {
            return { ok: true, status: 200, json: async () => ({ winner: null }) };
          }
          if (slowHop === 'routing-table') await blocked.promise;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              table: benchmarkRoutingTable,
              publishedAt: benchmarkRoutingTable.generatedAt,
            }),
          };
        });
        if (cacheHit) {
          cacheReadConversationState.mockResolvedValueOnce(conversationState(mockClassification));
        }

        let finished = false;
        const pending = Promise.resolve(
          decideRequest(mirrorPayload({ constraints: { promptTokensEstimate: 100 } }))
        ).then(response => {
          finished = true;
          return response;
        });
        try {
          await vi.waitFor(() => {
            expect(cacheReadConversationState).toHaveBeenCalledTimes(1);
            if (!cacheHit) expect(classifyNormalizedInput).toHaveBeenCalledTimes(1);
            expect(getMode).toHaveBeenCalledOnce();
            expect(getModelCapabilitiesMock).toHaveBeenCalledOnce();
            expect(benchmarkFetch).toHaveBeenCalledWith(
              'https://auto-routing-benchmark/admin/routing-table',
              expect.anything()
            );
          });
          await new Promise<void>(resolve => setImmediate(resolve));
          expect(finished).toBe(false);
          expect(classifyNormalizedInput).toHaveBeenCalledTimes(cacheHit ? 0 : 1);
        } finally {
          blocked.resolve();
          await pending;
        }

        const response = await pending;
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({
          cost: 0,
          decision: {
            model: 'google/gemini-2.5-flash-lite',
            reasoningEffort: null,
            source: 'benchmark',
            sticky: false,
          },
          classifierResult: { classification: mockClassification, normalized: normalizedInput },
        });
        expect(cacheReadConversationState).toHaveBeenCalledTimes(1);
        expect(classifyNormalizedInput).toHaveBeenCalledTimes(cacheHit ? 0 : 1);
      }
    );
  });

  describe('capability-aware routing', () => {
    // A two-candidate route where the cheaper model is text-only and the
    // second is image-capable. This lets a single fixture exercise both
    // the fresh and cached classification paths in decide.ts.
    const visionTable = {
      ...benchmarkRoutingTable,
      routes: {
        ...benchmarkRoutingTable.routes,
        'implementation/feature_development': [
          {
            model: 'text-only/chat',
            accuracy: 0.95,
            avgCostUsd: 0.001,
            meetsThreshold: true,
            reasoningEffort: null,
          },
          {
            model: 'vision/chat',
            accuracy: 0.85,
            avgCostUsd: 0.002,
            meetsThreshold: true,
            reasoningEffort: null,
          },
        ],
      },
    };

    function setVisionBenchmark() {
      benchmarkFetch.mockImplementation(async (url: string) => {
        if (String(url).includes('/admin/classifier-winner')) {
          return { ok: true, status: 200, json: async () => ({ winner: null }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            table: visionTable,
            publishedAt: visionTable.generatedAt,
          }),
        };
      });
    }

    function setVisionCaps() {
      dbWhereCaps.mockResolvedValue([
        { openrouterId: 'text-only/chat', inputModalities: [], contextLength: 1_000_000 },
        { openrouterId: 'vision/chat', inputModalities: ['image'], contextLength: 1_000_000 },
      ]);
    }

    it('reads the routing table once per constrained request', async () => {
      configGet.mockImplementation(async (key: string) =>
        key === 'routing_table_v1' ? JSON.stringify(benchmarkRoutingTable) : null
      );
      const response = await decideRequest(
        mirrorPayload({ constraints: { promptTokensEstimate: 100 } })
      );
      expect(response.status).toBe(200);
      const routingTableReads = configGet.mock.calls.filter(([key]) => key === 'routing_table_v1');
      expect(routingTableReads).toHaveLength(1);
    });

    it('skips a non-vision top candidate on the fresh-classification path', async () => {
      setVisionBenchmark();
      setVisionCaps();
      const response = await decideRequest(
        mirrorPayload({ constraints: { requiredInputModalities: ['image'] } })
      );
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        decision: { model: 'vision/chat', sticky: false },
      });
    });

    it('waits for fresh classification when the incumbent fails the current modality constraint', async () => {
      setVisionBenchmark();
      setVisionCaps();
      cacheReadConversationState.mockResolvedValue(
        conversationState(null, {
          model: 'text-only/chat',
          variant: null,
          routeKey: 'implementation/feature_development',
        })
      );
      const classifier = Promise.withResolvers<ClassifierRunResult>();
      classifyNormalizedInput.mockReturnValueOnce(classifier.promise);
      let finished = false;
      const pending = Promise.resolve(
        decideRequest(mirrorPayload({ constraints: { requiredInputModalities: ['image'] } }))
      ).then(response => {
        finished = true;
        return response;
      });
      try {
        await vi.waitFor(() => expect(classifyNormalizedInput).toHaveBeenCalledTimes(1));
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(finished).toBe(false);
      } finally {
        classifier.resolve(mockClassifierResult as ClassifierRunResult);
      }
      const response = await pending;
      await expect(response.json()).resolves.toMatchObject({
        cost: 0,
        decision: { model: 'vision/chat', sticky: false },
        classifierResult: { classification: mockClassification },
      });
    });

    it('skips a non-vision top candidate on the cached-classification-hit path', async () => {
      setVisionBenchmark();
      setVisionCaps();
      cacheReadConversationState.mockResolvedValueOnce(conversationState(mockClassification));
      const response = await decideRequest(
        mirrorPayload({ constraints: { requiredInputModalities: ['image'] } })
      );
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        decision: { model: 'vision/chat', sticky: false },
        classifierResult: { classification: mockClassification },
      });
      expect(classifyNormalizedInput).not.toHaveBeenCalled();
    });

    it('is byte-identical for an old-gateway payload (no constraints field)', async () => {
      vi.spyOn(Math, 'random').mockReturnValue(0);
      const response = await decideRequest(mirrorPayload());
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        decision: { model: 'google/gemini-2.5-flash-lite', sticky: false },
      });
      // No capability fetch on the old-gateway path: the DB chain is not
      // touched by the capability lookup.
      expect(dbWhereCaps).not.toHaveBeenCalled();
    });

    it('proceeds unfiltered when capability lookup fails and constraints only carry an estimate', async () => {
      vi.spyOn(Math, 'random').mockReturnValue(0);
      dbWhereCaps.mockRejectedValue(new Error('db down'));
      const response = await decideRequest(
        mirrorPayload({ constraints: { promptTokensEstimate: 1_000 } })
      );
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        decision: { model: 'google/gemini-2.5-flash-lite', sticky: false },
      });
    });

    it('returns null when capability lookup fails and constraints require an image', async () => {
      dbWhereCaps.mockRejectedValue(new Error('db down'));
      const response = await decideRequest(
        mirrorPayload({ constraints: { requiredInputModalities: ['image'] } })
      );
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        decision: null,
        classifierResult: { classification: mockClassification },
      });
    });

    it('treats a thrown capability lookup as missing capability data', async () => {
      getModelCapabilitiesMock.mockRejectedValueOnce(new Error('capabilities unavailable'));
      const imageResponse = await decideRequest(
        mirrorPayload({ constraints: { requiredInputModalities: ['image'] } })
      );
      expect(imageResponse.status).toBe(200);
      await expect(imageResponse.json()).resolves.toMatchObject({
        decision: null,
        classifierResult: { classification: mockClassification },
      });

      vi.spyOn(Math, 'random').mockReturnValue(0);
      getModelCapabilitiesMock.mockRejectedValueOnce(new Error('capabilities unavailable'));
      const estimateResponse = await decideRequest(
        mirrorPayload({ constraints: { promptTokensEstimate: 1_000 } })
      );
      expect(estimateResponse.status).toBe(200);
      await expect(estimateResponse.json()).resolves.toMatchObject({
        decision: { model: 'google/gemini-2.5-flash-lite', sticky: false },
      });
    });

    it('enforces file modality the same way it enforces image', async () => {
      // 'file' is a first-class modality in the gateway's request-side
      // detector and is in ENFORCED_MODALITIES. A candidate without
      // 'file' in its known input_modalities must be excluded.
      setVisionBenchmark();
      dbWhereCaps.mockResolvedValue([
        { openrouterId: 'text-only/chat', inputModalities: ['image'], contextLength: 1_000_000 },
        {
          openrouterId: 'vision/chat',
          inputModalities: ['image', 'file'],
          contextLength: 1_000_000,
        },
      ]);
      const response = await decideRequest(
        mirrorPayload({ constraints: { requiredInputModalities: ['file'] } })
      );
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        decision: { model: 'vision/chat', sticky: false },
      });
    });
  });

  it('returns health as public static liveness without requiring a credential', async () => {
    const response = await request('/health');

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      status: 'ok',
      service: 'auto-routing',
    });
  });

  it('classifies mirrored requests and logs the decision with caller context', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(Math, 'random').mockReturnValue(0);

    const response = await decideRequest(mirrorPayload());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      cost: 0,
      decision: {
        model: expect.any(String),
        taskType: 'implementation',
        subtaskType: 'feature_development',
        source: 'benchmark',
        tableVersion: 'bench-run-1',
        reasoningEffort: null,
        sticky: false,
        switchReason: null,
        routing: {
          labelSource: 'fresh',
          switched: null,
          mode: {
            configured: 'cost_per_accuracy',
            source: 'default',
            effective: 'cost_per_accuracy',
            override: null,
          },
          freshPick: { model: 'google/gemini-2.5-flash-lite', variant: null },
          candidates: [
            {
              model: 'google/gemini-2.5-flash-lite',
              variant: null,
              accuracy: 0.9,
              avgCostUsd: 0.002,
              estimatedRequestCostUsd: null,
            },
            {
              model: 'google/gemini-2.5-flash',
              variant: null,
              accuracy: 0.85,
              avgCostUsd: 0.002,
              estimatedRequestCostUsd: null,
            },
            {
              model: 'anthropic/claude-sonnet-4.6',
              variant: null,
              accuracy: 0.8,
              avgCostUsd: 0.005,
              estimatedRequestCostUsd: null,
            },
          ],
          candidateCount: 3,
        },
      },
      classifierResult: {
        classification: mockClassification,
        normalized: normalizedInput,
      },
    });
    expect(classifyNormalizedInput).toHaveBeenCalledWith(
      env,
      normalizedInput,
      'typesafe/jev-1.13',
      executionCtx,
      undefined,
      expect.any(Number)
    );
    expect(writeDataPoint).toHaveBeenCalledWith({
      indexes: ['google/gemini-2.5-flash-lite'],
      blobs: [
        'google/gemini-2.5-flash-lite',
        'other',
        'classified',
        'implementation',
        'feature_development',
        'medium',
        'medium',
        'code_change',
        '1',
        'decision',
      ],
      doubles: [expect.any(Number), 0.00000123, 0.82, 0],
    });
    expect(logSpy).toHaveBeenCalledTimes(1);
    const [logMessage] = logSpy.mock.calls[0] ?? [];
    expect(JSON.parse(String(logMessage))).toMatchObject({
      event: 'auto_routing_decision',
      status: 'classified',
      cacheHit: false,
      userIdHash: expect.stringMatching(/^[0-9a-f]{16}$/),
      isAnonymousUser: false,
      sessionId: 'task-123',
      clientRequestId: 'req-1',
      hasMachineId: true,
      mode: 'code',
      uaPrefix: 'Kilo-Code/4.106.0',
      bodyBytes: 2048,
      sticky: false,
      incumbentModel: null,
      switched: false,
      switchReason: null,
      routeChanged: null,
      contextTokens: null,
      sampled: true,
    });
    // The raw user id (which embeds the client IP for anonymous users) must
    // never reach persisted logs.
    expect(String(logMessage)).not.toContain('user-1');
  });

  describe.each(['efficient', 'frontier'] as const)('%s platform modes', router => {
    it.each([
      { userMode: 'best_accuracy', orgMode: null, pool: null, expected: 'accurate/model' },
      {
        userMode: 'best_accuracy',
        orgMode: null,
        pool: [{ model: 'owner/pool-model' }],
        expected: 'accurate/model',
      },
      {
        userMode: 'best_accuracy',
        orgMode: 'cost_per_accuracy',
        pool: [{ model: 'owner/pool-model' }],
        expected: 'cheap/model',
      },
      {
        userMode: 'cost_per_accuracy',
        orgMode: 'best_accuracy',
        pool: null,
        expected: 'accurate/model',
      },
      { userMode: null, orgMode: null, pool: null, expected: 'cheap/model' },
    ] satisfies {
      userMode: AutoRoutingMode | null;
      orgMode: AutoRoutingMode | null;
      pool: { model: string }[] | null;
      expected: string;
    }[])(
      'applies saved mode precedence without serving owner pools: %j',
      async ({ userMode, orgMode, pool, expected }) => {
        const readStoredSettings = vi.fn(async () => ({ mode: userMode, pool }));
        modeConfigGet.mockImplementation((key: string) => ({
          getMode: async () => (key.startsWith('org:') ? orgMode : userMode),
          readStoredSettings,
        }));
        benchmarkFetch.mockImplementation(async (url: string) => {
          if (String(url).includes('/admin/classifier-winner')) {
            return { ok: true, status: 200, json: async () => ({ winner: null }) };
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({
              table: {
                ...benchmarkRoutingTable,
                version: `platform-${router}`,
                routes: {
                  'implementation/feature_development': [
                    {
                      model: 'cheap/model',
                      accuracy: 0.8,
                      avgCostUsd: 0.001,
                      meetsThreshold: true,
                      reasoningEffort: null,
                    },
                    {
                      model: 'accurate/model',
                      accuracy: 0.95,
                      avgCostUsd: 0.1,
                      meetsThreshold: true,
                      reasoningEffort: null,
                    },
                  ],
                },
              },
              publishedAt: benchmarkRoutingTable.generatedAt,
            }),
          };
        });

        const response = await decideRequest(
          mirrorPayload({
            router,
            organizationId: '00000000-0000-4000-8000-000000000001',
          })
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({
          decision: { model: expected, tableVersion: `platform-${router}` },
        });
        expect(modeConfigIdFromName).toHaveBeenCalledWith('user:user-1');
        expect(modeConfigIdFromName).toHaveBeenCalledWith(
          'org:00000000-0000-4000-8000-000000000001'
        );
        expect(readStoredSettings).not.toHaveBeenCalled();
        expect(dbSelect).not.toHaveBeenCalled();
        const benchmarkPaths = benchmarkFetch.mock.calls.map(
          ([url]) => new URL(String(url)).pathname
        );
        expect(benchmarkPaths).toContain('/admin/routing-table');
        expect(
          benchmarkPaths.filter(
            path => path !== '/admin/routing-table' && path !== '/admin/classifier-winner'
          )
        ).toEqual([]);
      }
    );
  });

  describe('/admin/routing-mode', () => {
    it.each(['user', 'org'] as const)(
      'reads %s modes without consulting converted routers',
      async ownerType => {
        const getMode = vi.fn(async () => 'best_accuracy');
        const readStoredSettings = vi.fn();
        modeConfigGet.mockImplementation(() => ({ getMode, readStoredSettings }));

        const response = await request(
          `/admin/routing-mode?ownerType=${ownerType}&ownerId=owner-1`,
          { headers: { authorization: 'Bearer classifier-token' } }
        );

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toEqual({
          ownerType,
          ownerId: 'owner-1',
          mode: 'best_accuracy',
          configuredMode: 'best_accuracy',
          defaultMode: 'cost_per_accuracy',
        });
        expect(modeConfigIdFromName).toHaveBeenCalledWith(`${ownerType}:owner-1`);
        expect(getMode).toHaveBeenCalledOnce();
        expect(readStoredSettings).not.toHaveBeenCalled();
        expect(dbSelect).not.toHaveBeenCalled();
      }
    );

    it('updates and clears the same owner mode used by both platform tiers', async () => {
      const modes: Record<string, AutoRoutingMode | null> = {};
      modeConfigGet.mockImplementation((key: string) => ({
        getMode: async () => modes[key] ?? null,
        setMode: async (mode: AutoRoutingMode | null) => {
          modes[key] = mode;
        },
      }));
      const owner = { ownerType: 'org', ownerId: 'org-1' };
      for (const mode of ['best_accuracy', null] as const) {
        const response = await request('/admin/routing-mode', {
          method: 'PUT',
          headers: {
            authorization: 'Bearer classifier-token',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ ...owner, mode }),
        });
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toEqual({
          ...owner,
          mode: mode ?? 'cost_per_accuracy',
          configuredMode: mode,
          defaultMode: 'cost_per_accuracy',
        });
        const saved = await request('/admin/routing-mode?ownerType=org&ownerId=org-1', {
          headers: { authorization: 'Bearer classifier-token' },
        });
        await expect(saved.json()).resolves.toMatchObject({
          configuredMode: mode,
          mode: mode ?? 'cost_per_accuracy',
        });
      }
      expect(modes).toEqual({ 'org:org-1': null });
      expect(dbSelect).not.toHaveBeenCalled();
    });

    it('returns default mode with an unconfigured null mode', async () => {
      const response = await request('/admin/routing-mode?ownerType=user&ownerId=user-1', {
        headers: { authorization: 'Bearer classifier-token' },
      });
      await expect(response.json()).resolves.toMatchObject({
        mode: 'cost_per_accuracy',
        configuredMode: null,
        defaultMode: 'cost_per_accuracy',
      });
    });

    it.each([
      { method: 'GET', path: '/admin/routing-mode?ownerType=team&ownerId=owner-1' },
      { method: 'GET', path: '/admin/routing-mode?ownerType=user' },
      { method: 'PUT', path: '/admin/routing-mode', body: '{' },
      {
        method: 'PUT',
        path: '/admin/routing-mode',
        body: JSON.stringify({ ownerType: 'user', ownerId: 'user-1', mode: 'fastest' }),
      },
    ])('rejects invalid mode requests: %j', async ({ method, path, ...init }) => {
      const response = await request(path, {
        ...init,
        method,
        headers: {
          authorization: 'Bearer classifier-token',
          'content-type': 'application/json',
        },
      });
      expect(response.status).toBe(400);
      expect(modeConfigGet).not.toHaveBeenCalled();
    });

    it.each(['GET', 'PUT'])('requires internal authentication for %s', async method => {
      const response = await request('/admin/routing-mode?ownerType=user&ownerId=user-1', {
        method,
        headers: { 'content-type': 'application/json' },
        ...(method === 'PUT'
          ? { body: JSON.stringify({ ownerType: 'user', ownerId: 'user-1', mode: null }) }
          : {}),
      });
      expect(response.status).toBe(401);
      expect(modeConfigGet).not.toHaveBeenCalled();
    });
  });

  it('filters denied routing-policy models from the full decide path', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);

    const response = await decideRequest(
      mirrorPayload({
        routingPolicy: { deniedModelIds: ['google/gemini-2.5-flash-lite'] },
      })
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      decision: {
        model: 'google/gemini-2.5-flash',
        taskType: 'implementation',
        subtaskType: 'feature_development',
        source: 'benchmark',
        tableVersion: 'bench-run-1',
        sticky: false,
      },
    });
  });

  it('serves a cached classification for the session without calling the classifier', async () => {
    cacheReadConversationState.mockResolvedValueOnce(conversationState(mockClassification));

    const response = await decideRequest(mirrorPayload());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      cost: 0,
      decision: {
        model: expect.any(String),
        taskType: 'implementation',
        subtaskType: 'feature_development',
        source: 'benchmark',
        tableVersion: 'bench-run-1',
        reasoningEffort: null,
        sticky: false,
        routing: { labelSource: 'cached', switched: null },
      },
      classifierResult: { classification: mockClassification },
    });
    expect(cacheIdFromName).toHaveBeenCalledWith('efficient:user:user-1:task:task-123');
    expect(classifyNormalizedInput).not.toHaveBeenCalled();
    // The classification is not re-cached; only the served model is
    // remembered for session stickiness.
    expect(cachePutEntry).toHaveBeenCalledTimes(1);
    expect(cachePutEntry).toHaveBeenCalledWith('sticky', {
      model: 'google/gemini-2.5-flash-lite',
      variant: null,
      routeKey: 'implementation/feature_development',
    });
    expect(writeDataPoint).toHaveBeenCalledWith(
      expect.objectContaining({
        blobs: expect.arrayContaining(['classified', 'decision']),
        doubles: [0, 0, mockClassification.confidence, 1],
      })
    );
  });

  it('sends the sticky write on a cache hit with a fresh matching sticky to advance its generation', async () => {
    const sticky = {
      model: 'google/gemini-2.5-flash-lite',
      variant: null,
      routeKey: 'implementation/feature_development',
    };
    cacheReadConversationState.mockResolvedValueOnce(conversationState(mockClassification, sticky));

    const response = await decideRequest(mirrorPayload());

    expect(response.status).toBe(200);
    await drainBackgroundTasks();
    expect(cachePutStickyDecision).toHaveBeenCalledTimes(1);
    expect(cachePutStickyDecision).toHaveBeenCalledWith(sticky, expect.any(Number));
  });

  it('rewrites a fresh sticky entry when the decision changes on a cache hit', async () => {
    cacheReadConversationState.mockResolvedValueOnce(
      conversationState(mockClassification, {
        model: 'other/model',
        variant: null,
        routeKey: 'implementation/feature_development',
      })
    );

    const response = await decideRequest(mirrorPayload());

    expect(response.status).toBe(200);
    await drainBackgroundTasks();
    expect(cachePutStickyDecision).toHaveBeenCalledTimes(1);
  });

  it('caches fresh classifications for the conversation in one batched RPC', async () => {
    const response = await decideRequest(mirrorPayload());

    expect(response.status).toBe(200);
    await drainBackgroundTasks();
    expect(cachePutConversationState).toHaveBeenCalledTimes(1);
    expect(cachePutConversationState).toHaveBeenCalledWith(
      expect.stringMatching(/^efficient:google\/gemini-2\.5-flash-lite:[0-9a-f]{16}$/),
      expect.objectContaining({ taskType: 'implementation' }),
      {
        model: 'google/gemini-2.5-flash-lite',
        variant: null,
        routeKey: 'implementation/feature_development',
      },
      expect.any(Number),
      expect.objectContaining({
        core: expect.objectContaining({ model: 'auto-routing/classifier' }),
      })
    );
    expect(cacheRecordClassifierUsage).not.toHaveBeenCalled();
  });

  it('falls back to retained cache writes when putConversationState is unavailable', async () => {
    cachePutConversationState.mockRejectedValueOnce(
      new Error('The RPC method is not implemented by this Durable Object')
    );

    const response = await decideRequest(mirrorPayload());

    expect(response.status).toBe(200);
    await drainBackgroundTasks();
    expect(cachePutEntry).toHaveBeenCalledWith(
      expect.stringMatching(/^efficient:google\/gemini-2\.5-flash-lite:[0-9a-f]{16}$/),
      expect.objectContaining({ taskType: 'implementation' })
    );
    expect(cachePutStickyDecision).toHaveBeenCalledTimes(1);
  });

  it('waits for classification on the first turn', async () => {
    const classifier = Promise.withResolvers<typeof mockClassifierResult>();
    classifyNormalizedInput.mockReturnValueOnce(classifier.promise);
    let finished = false;
    const pending = Promise.resolve(decideRequest(mirrorPayload())).then(response => {
      finished = true;
      return response;
    });
    try {
      await vi.waitFor(() => expect(classifyNormalizedInput).toHaveBeenCalledTimes(1));
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(finished).toBe(false);
    } finally {
      classifier.resolve(mockClassifierResult);
    }
    await expect((await pending).json()).resolves.toMatchObject({
      cost: 0,
      classifierResult: { classification: mockClassification },
    });
  });

  it('starts classification within the cold cache read budget when the state read is slow', async () => {
    const slowCacheRead = Promise.withResolvers<TestConversationState>();
    cacheReadConversationState.mockReturnValueOnce(slowCacheRead.promise);
    const pending = decideRequest(mirrorPayload());
    try {
      await vi.waitFor(() => expect(classifyNormalizedInput).toHaveBeenCalledTimes(1), {
        timeout: 2_000,
        interval: 10,
      });
      const budgetMs = classifyNormalizedInput.mock.calls[0][5];
      expect(budgetMs).toBeGreaterThanOrEqual(500);
      expect(budgetMs).toBeLessThan(4_200);
      const response = await pending;
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        cost: 0,
        classifierResult: { classification: mockClassification },
      });
    } finally {
      slowCacheRead.resolve(conversationState());
    }
    await drainBackgroundTasks();
  });

  describe('turn-one speculative classification', () => {
    const classifierModel = 'typesafe/jev-1.13';
    const classifierResult: ClassifierRunResult = {
      ...mockClassifierResult,
      classifierModel,
      classification: mockClassification as ClassifierOutput,
    };
    const generation = 1_780_000_000_000;

    beforeEach(() => {
      vi.spyOn(Date, 'now').mockReturnValue(generation);
      vi.spyOn(performance, 'now').mockReturnValue(10);
    });

    const untrackedIdentity = { sessionId: null, machineId: null } as const;

    async function expectClassifierUsage(
      input: NormalizedClassifierInput,
      kind: ClassifierCallKind,
      cost: number,
      payloadOverrides: Record<string, unknown> = {},
      mode: 'standalone' | 'coalesced' = 'standalone'
    ) {
      await drainBackgroundTasks();
      const payload = mirrorPayload({ input, ...payloadOverrides });
      const hashes = await computeContentHashes(input);
      const expected = await buildClassifierUsage(
        payload,
        {
          scope: 'efficient',
          conversationKey: deriveConversationKey(payload, hashes),
          classifierModel,
          contentHash: hashes.exact,
          kind,
          requestStart: `${generation}:10`,
          requestedModel: input.requestedModel,
        },
        cost,
        new Date(generation).toISOString()
      );
      const wire = toUsageRecordWireBody(expected);
      if (mode === 'coalesced') {
        expect(cacheRecordClassifierUsage).not.toHaveBeenCalled();
        expect(cachePutConversationState).toHaveBeenCalledWith(
          expect.any(String),
          expect.anything(),
          expect.anything(),
          expect.any(Number),
          wire
        );
      } else {
        expect(cacheRecordClassifierUsage).toHaveBeenCalledTimes(1);
        expect(cacheRecordClassifierUsage).toHaveBeenCalledWith(wire);
      }
      expect(mockedFetch).toHaveBeenCalledTimes(1);
      const body = mockedFetch.mock.calls[0]?.[1]?.body;
      expect(typeof body).toBe('string');
      expect(JSON.parse(body as string)).toEqual(wire);
    }

    describe.each([1, 2])('messageCount=%s', messageCount => {
      it.each(['classifier', 'cache'] as const)(
        'races the DO read against the classifier when %s settles first',
        async first => {
          const cache = Promise.withResolvers<TestConversationState>();
          const classifier = Promise.withResolvers<ClassifierRunResult>();
          cacheReadConversationState.mockReturnValueOnce(cache.promise);
          classifyNormalizedInput.mockReturnValueOnce(classifier.promise);
          vi.spyOn(Math, 'random').mockReturnValue(0);
          const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
          let now = 10;
          vi.spyOn(performance, 'now').mockImplementation(() => now);
          let finished = false;
          const pending = Promise.resolve(
            decideRequest(
              mirrorPayload({ ...untrackedIdentity, input: { ...normalizedInput, messageCount } })
            )
          ).then(response => {
            finished = true;
            return response;
          });
          try {
            await vi.waitFor(() => {
              expect(cacheReadConversationState).toHaveBeenCalledTimes(1);
              expect(classifyNormalizedInput).toHaveBeenCalledTimes(1);
            });
            expect(finished).toBe(false);
            now = 30;
            if (first === 'classifier') {
              classifier.resolve(classifierResult);
              await vi.waitFor(() => expect(finished).toBe(true));
            } else {
              cache.resolve(conversationState());
              await new Promise<void>(resolve => setImmediate(resolve));
              expect(finished).toBe(false);
              now = 70;
              classifier.resolve(classifierResult);
            }
            const response = await pending;
            if (first === 'classifier') {
              expect(cachePutStickyDecision).not.toHaveBeenCalled();
            }
            await expect(response.json()).resolves.toMatchObject({
              cost: 0,
              classifierResult: { classification: mockClassification },
            });
            expect(logSpy).toHaveBeenCalledWith(
              expect.stringContaining('"classification":"speculative"')
            );
            const [message] = logSpy.mock.calls[0] ?? [];
            expect(JSON.parse(String(message))).toMatchObject({
              classification: 'speculative',
              classifierCostCredits: classifierResult.cost,
              timings: {
                classifierMs: first === 'classifier' ? 20 : 60,
                cacheReadMs: first === 'classifier' ? null : 20,
                totalMs: first === 'classifier' ? 20 : 60,
              },
            });
          } finally {
            cache.resolve(conversationState());
            classifier.resolve(classifierResult);
            await pending;
          }
          await expectClassifierUsage(
            { ...normalizedInput, messageCount } as NormalizedClassifierInput,
            'speculative',
            classifierResult.cost ?? 0,
            untrackedIdentity,
            first === 'cache' ? 'coalesced' : 'standalone'
          );
          expect(cachePutEntry).toHaveBeenCalledWith(
            expect.stringMatching(/^efficient:typesafe\/jev-1\.13:/),
            mockClassification
          );
          expect(cachePutStickyDecision).toHaveBeenCalledTimes(1);
        }
      );
    });

    async function startSpeculativeRace(result: ClassifierRunResult = classifierResult) {
      const store = mockStoredConversation();
      const cache = Promise.withResolvers<TestConversationState>();
      const classifier = Promise.withResolvers<ClassifierRunResult>();
      const mode = Promise.withResolvers<null>();
      modeConfigGet.mockImplementationOnce(() => ({
        getMode: () => mode.promise,
        readStoredSettings: vi.fn(async () => ({ mode: null, pool: null })),
      }));
      cacheReadConversationState.mockReturnValueOnce(cache.promise);
      classifyNormalizedInput.mockReturnValueOnce(classifier.promise);
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      let finished = false;
      const pending = Promise.resolve(
        decideRequest(
          mirrorPayload({ ...untrackedIdentity, input: { ...normalizedInput, messageCount: 2 } })
        )
      ).then(response => {
        finished = true;
        return response;
      });
      await vi.waitFor(() => {
        expect(cacheReadConversationState).toHaveBeenCalledTimes(1);
        expect(classifyNormalizedInput).toHaveBeenCalledTimes(1);
      });
      classifier.resolve(result);
      await new Promise<void>(resolve => setImmediate(resolve));
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(finished).toBe(false);
      return { store, cache, mode, logSpy, pending, isFinished: () => finished };
    }

    it('preserves a sticky incumbent that settles while routing loads after the speculative win', async () => {
      const race = await startSpeculativeRace();
      race.cache.resolve(
        conversationState(null, {
          model: 'google/gemini-2.5-flash',
          variant: null,
          routeKey: 'implementation/feature_development',
        })
      );
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(race.isFinished()).toBe(false);
      race.mode.resolve(null);
      await expect((await race.pending).json()).resolves.toMatchObject({
        cost: 0,
        decision: { model: 'google/gemini-2.5-flash', sticky: true },
        classifierResult: null,
      });
      await drainBackgroundTasks();
      const [decisionLog] = decisionLogs(race.logSpy);
      expect(decisionLog).toMatchObject({
        classification: 'background',
        incumbentModel: 'google/gemini-2.5-flash',
        switched: false,
        timings: { cacheReadMs: 0 },
      });
      await expectClassifierUsage(
        { ...normalizedInput, messageCount: 2 } as NormalizedClassifierInput,
        'speculative',
        classifierResult.cost ?? 0,
        untrackedIdentity,
        'coalesced'
      );
    });

    it('keeps sticky_immediate when the DO settles before routing on a changed route', async () => {
      const planningResult: ClassifierRunResult = {
        ...classifierResult,
        classification: {
          ...classifierResult.classification,
          taskType: 'planning_design',
          subtaskType: 'system_design',
        },
      };
      const race = await startSpeculativeRace(planningResult);
      race.cache.resolve(
        conversationState(null, {
          model: 'google/gemini-2.5-flash',
          variant: null,
          routeKey: 'implementation/feature_development',
        })
      );
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(race.isFinished()).toBe(false);
      race.mode.resolve(null);
      await expect((await race.pending).json()).resolves.toMatchObject({
        cost: 0,
        decision: { model: 'google/gemini-2.5-flash', sticky: true },
        classifierResult: null,
      });
      await drainBackgroundTasks();
      expect(race.store.get('sticky')).toMatchObject({
        model: 'anthropic/claude-sonnet-4.6',
        routeKey: 'planning_design/system_design',
      });
      const [decisionLog] = decisionLogs(race.logSpy);
      expect(decisionLog).toMatchObject({
        classification: 'background',
        incumbentModel: 'google/gemini-2.5-flash',
        decidedModel: 'anthropic/claude-sonnet-4.6',
        switched: true,
        routeChanged: true,
        timings: { cacheReadMs: 0 },
      });
      await expectClassifierUsage(
        { ...normalizedInput, messageCount: 2 } as NormalizedClassifierInput,
        'speculative',
        classifierResult.cost ?? 0,
        untrackedIdentity,
        'coalesced'
      );
    });

    it('returns without an incumbent when the DO read is still pending after routing loads', async () => {
      const race = await startSpeculativeRace();
      race.mode.resolve(null);
      await expect((await race.pending).json()).resolves.toMatchObject({
        cost: 0,
        decision: { model: 'google/gemini-2.5-flash-lite' },
        classifierResult: { classification: mockClassification },
      });
      expect(race.isFinished()).toBe(true);
      const [decisionLog] = decisionLogs(race.logSpy);
      expect(decisionLog).toMatchObject({
        classification: 'speculative',
        incumbentModel: null,
        timings: { cacheReadMs: null },
      });
      race.cache.resolve(conversationState());
      await drainBackgroundTasks();
      await expectClassifierUsage(
        { ...normalizedInput, messageCount: 2 } as NormalizedClassifierInput,
        'speculative',
        classifierResult.cost ?? 0,
        untrackedIdentity
      );
    });

    it.each([
      {
        label: 'does not overwrite an existing sticky from a late DO read',
        lateState: conversationState(null, {
          model: 'google/gemini-2.5-flash',
          variant: null,
          routeKey: 'implementation/feature_development',
        }),
        expectedWrites: 0,
      },
      {
        label: 'writes sticky after a late DO read confirms a cold miss',
        lateState: conversationState(),
        expectedWrites: 1,
      },
    ])('$label', async ({ lateState, expectedWrites }) => {
      const race = await startSpeculativeRace();
      race.mode.resolve(null);
      await expect((await race.pending).json()).resolves.toMatchObject({
        cost: 0,
        decision: { model: 'google/gemini-2.5-flash-lite' },
        classifierResult: { classification: mockClassification },
      });
      expect(cachePutStickyDecision).not.toHaveBeenCalled();
      race.cache.resolve(lateState);
      await drainBackgroundTasks();
      expect(cachePutStickyDecision).toHaveBeenCalledTimes(expectedWrites);
    });

    it.each<{
      label: string;
      overrides: Partial<NormalizedClassifierInput>;
      payloadOverrides?: Record<string, unknown>;
    }>([
      {
        label: 'responses API despite messageCount 1',
        overrides: { apiKind: 'responses', messageCount: 1 },
      },
      {
        label: 'unknown messageCount (null)',
        overrides: { messageCount: null },
      },
      {
        label: 'messages API with messageCount 2',
        overrides: { apiKind: 'messages', messageCount: 2 },
      },
      {
        label: 'chat_completions with messageCount 2 and no system prompt',
        overrides: { messageCount: 2, systemPromptPrefix: null },
      },
      {
        label: 'request with latestUserPromptPrefix set',
        overrides: { messageCount: 1, latestUserPromptPrefix: 'Follow-up turn.' },
      },
      {
        label: 'tracked sessionId despite messageCount 1',
        overrides: { messageCount: 1 },
        payloadOverrides: { sessionId: 'task-123', machineId: null },
      },
      {
        label: 'tracked machineId despite messageCount 1',
        overrides: { messageCount: 1 },
        payloadOverrides: { sessionId: null, machineId: 'machine-1' },
      },
    ])(
      'waits for the DO read on $label',
      async ({ overrides, payloadOverrides = untrackedIdentity }) => {
        mockStoredConversation();
        const cache = Promise.withResolvers<TestConversationState>();
        const classifier = Promise.withResolvers<ClassifierRunResult>();
        cacheReadConversationState.mockReturnValueOnce(cache.promise);
        classifyNormalizedInput.mockReturnValueOnce(classifier.promise);
        const input: NormalizedClassifierInput = { ...normalizedInput, ...overrides };
        const stickyState = conversationState(null, {
          model: 'google/gemini-2.5-flash-lite',
          variant: null,
          routeKey: 'implementation/feature_development',
        });
        let finished = false;
        const pending = Promise.resolve(
          decideRequest(mirrorPayload({ ...payloadOverrides, input }))
        ).then(response => {
          finished = true;
          return response;
        });
        try {
          await vi.waitFor(() => {
            expect(cacheReadConversationState).toHaveBeenCalledTimes(1);
            expect(classifyNormalizedInput).toHaveBeenCalledTimes(1);
          });
          classifier.resolve(classifierResult);
          await new Promise<void>(resolve => setImmediate(resolve));
          await new Promise<void>(resolve => setImmediate(resolve));
          expect(finished).toBe(false);
          cache.resolve(stickyState);
        } finally {
          cache.resolve(stickyState);
          classifier.resolve(classifierResult);
          await pending;
        }
        await expect((await pending).json()).resolves.toMatchObject({
          cost: 0,
          decision: {
            model: 'google/gemini-2.5-flash-lite',
            routing: { labelSource: 'sticky', switched: false },
          },
          classifierResult: null,
        });
        await drainBackgroundTasks();
        await expectClassifierUsage(
          input,
          'speculative',
          classifierResult.cost ?? 0,
          payloadOverrides,
          'coalesced'
        );
      }
    );

    describe.each(['success', 'billed failure'] as const)('cache hit with %s', result => {
      it.each(['before', 'after'] as const)(
        'bills the speculative cost once when classification settles %s the response',
        async order => {
          const store = mockStoredConversation();
          const input = { ...normalizedInput, messageCount: 2 };
          const hashes = await computeContentHashes(input as NormalizedClassifierInput);
          store.set(`${classifierModel}:${hashes.exact}`, mockClassification);
          const cache = Promise.withResolvers<TestConversationState>();
          const classifier = Promise.withResolvers<ClassifierRunResult>();
          cacheReadConversationState.mockReturnValueOnce(cache.promise);
          classifyNormalizedInput.mockReturnValueOnce(classifier.promise);
          vi.spyOn(Math, 'random').mockReturnValue(0.99);
          const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
          const settleClassifier = () => {
            if (result === 'success') classifier.resolve(classifierResult);
            else {
              classifier.reject(
                new ClassifierRunError('Invalid classification', {
                  cost: classifierResult.cost,
                  classifierModel,
                  failureStage: 'invalid_response',
                })
              );
            }
          };
          let response: Response | undefined;
          const pending = Promise.resolve(decideRequest(mirrorPayload({ input }))).then(value => {
            response = value;
            return value;
          });
          try {
            await vi.waitFor(() => {
              expect(cacheReadConversationState).toHaveBeenCalledTimes(1);
              expect(classifyNormalizedInput).toHaveBeenCalledTimes(1);
            });
            if (order === 'before') {
              settleClassifier();
              await new Promise<void>(resolve => setImmediate(resolve));
            }
            cache.resolve(conversationState(mockClassification));
            await vi.waitFor(() => expect(response).toBeDefined());
            await expect((await pending).json()).resolves.toMatchObject({
              cost: 0,
              classifierResult: { classification: mockClassification },
            });
            if (order === 'after') expect(cacheRecordClassifierUsage).not.toHaveBeenCalled();
            if (order === 'before') {
              expect(logSpy).toHaveBeenCalledWith(
                expect.stringContaining('"classification":"cache"')
              );
            } else {
              expect(logSpy).not.toHaveBeenCalled();
              expect(writeDataPoint).not.toHaveBeenCalled();
            }
          } finally {
            cache.resolve(conversationState(mockClassification));
            settleClassifier();
            await pending;
            await drainBackgroundTasks();
          }
          expect(logSpy).toHaveBeenCalledTimes(1);
          const [logMessage] = logSpy.mock.calls[0] ?? [];
          const loggedDecision = JSON.parse(String(logMessage));
          expect(loggedDecision).toMatchObject({
            event: 'auto_routing_decision',
            classification: 'cache',
            cacheHit: true,
            classifierCostCredits: classifierResult.cost,
            sampled: false,
            timings: { classifierMs: expect.any(Number) },
          });
          expect(loggedDecision).not.toHaveProperty('deferredClassifierCostCredits');
          expect(writeDataPoint).toHaveBeenCalledTimes(1);
          expect(writeDataPoint).toHaveBeenCalledWith(
            expect.objectContaining({
              doubles: [0, classifierResult.cost, mockClassification.confidence, 1],
            })
          );
          await expectClassifierUsage(
            input as NormalizedClassifierInput,
            'speculative',
            classifierResult.cost ?? 0
          );
          await expect(
            (await decideRequest(mirrorPayload({ input }))).json()
          ).resolves.toMatchObject({
            cost: 0,
          });
          await drainBackgroundTasks();
          await expect(
            (await decideRequest(mirrorPayload({ input }))).json()
          ).resolves.toMatchObject({
            cost: 0,
          });
          expect(classifyNormalizedInput).toHaveBeenCalledTimes(1);
          await expectClassifierUsage(
            input as NormalizedClassifierInput,
            'speculative',
            classifierResult.cost ?? 0
          );
        }
      );
    });

    it('does not speculate for later turns', async () => {
      const cache = Promise.withResolvers<TestConversationState>();
      cacheReadConversationState.mockReturnValueOnce(cache.promise);
      const pending = decideRequest(mirrorPayload());
      try {
        await vi.waitFor(() => expect(cacheReadConversationState).toHaveBeenCalledTimes(1));
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(classifyNormalizedInput).not.toHaveBeenCalled();
      } finally {
        cache.resolve(conversationState());
        await pending;
      }
      expect(classifyNormalizedInput).toHaveBeenCalledTimes(1);
      await expectClassifierUsage(
        normalizedInput as NormalizedClassifierInput,
        'sync',
        mockClassifierResult.cost,
        {},
        'coalesced'
      );
    });

    it('does not speculate for a hot-cache hit', async () => {
      const input = { ...normalizedInput, messageCount: 2 };
      cacheReadConversationState.mockResolvedValueOnce(conversationState(mockClassification));
      await decideRequest(mirrorPayload({ input: { ...input, messageCount: 3 } }));
      expect(classifyNormalizedInput).not.toHaveBeenCalled();
      const cache = Promise.withResolvers<TestConversationState>();
      cacheReadConversationState.mockReturnValueOnce(cache.promise);
      const pending = decideRequest(mirrorPayload({ input }));
      try {
        await vi.waitFor(() => expect(cacheReadConversationState).toHaveBeenCalledTimes(2));
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(classifyNormalizedInput).not.toHaveBeenCalled();
      } finally {
        cache.resolve(conversationState());
      }
      await expect((await pending).json()).resolves.toMatchObject({
        cost: 0,
        classifierResult: { classification: mockClassification },
      });
      expect(classifyNormalizedInput).not.toHaveBeenCalled();
      await drainBackgroundTasks();
      expect(cacheRecordClassifierUsage).not.toHaveBeenCalled();
    });

    it.each(['success', 'billed failure'] as const)(
      'reuses the speculative %s for a sticky-immediate response without billing it twice',
      async result => {
        const store = mockStoredConversation();
        store.set('sticky', {
          model: 'google/gemini-2.5-flash-lite',
          variant: null,
          routeKey: 'implementation/feature_development',
        });
        const input = { ...normalizedInput, messageCount: 2 };
        const classifier = Promise.withResolvers<ClassifierRunResult>();
        classifyNormalizedInput.mockReturnValueOnce(classifier.promise);
        vi.spyOn(Math, 'random').mockReturnValue(0.99);
        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        let response: Response | undefined;
        const pending = Promise.resolve(decideRequest(mirrorPayload({ input }))).then(value => {
          response = value;
          return value;
        });
        try {
          await vi.waitFor(() => expect(response).toBeDefined());
          await expect((await pending).json()).resolves.toMatchObject({
            cost: 0,
            decision: {
              model: 'google/gemini-2.5-flash-lite',
              // Read before the background classifier settles; its result can never reach it.
              routing: { labelSource: 'sticky', switched: false },
            },
            classifierResult: null,
          });
          expect(classifyNormalizedInput).toHaveBeenCalledTimes(1);
          expect(cacheRecordClassifierUsage).not.toHaveBeenCalled();
        } finally {
          if (result === 'success') classifier.resolve(classifierResult);
          else {
            classifier.reject(
              new ClassifierRunError('Invalid classification', {
                cost: classifierResult.cost,
                classifierModel,
                failureStage: 'invalid_response',
              })
            );
          }
          await pending;
          await drainBackgroundTasks();
        }
        await expectClassifierUsage(
          input as NormalizedClassifierInput,
          'speculative',
          classifierResult.cost ?? 0,
          {},
          result === 'success' ? 'coalesced' : 'standalone'
        );
        const decisionLogs = [...logSpy.mock.calls, ...warnSpy.mock.calls]
          .map(([message]) => JSON.parse(String(message)))
          .filter(entry => entry.event === 'auto_routing_decision');
        expect(decisionLogs).toHaveLength(1);
        expect(decisionLogs[0]).toMatchObject({
          classification: 'background',
          classifierCostCredits: classifierResult.cost,
          sampled: false,
        });
        expect(decisionLogs[0]).not.toHaveProperty('deferredClassifierCostCredits');
        expect(writeDataPoint).toHaveBeenCalledTimes(1);
        expect(writeDataPoint.mock.calls[0]?.[0]?.doubles[1]).toBe(classifierResult.cost);
        classifyNormalizedInput.mockRejectedValue(new Error('unbilled failure'));
        await expect((await decideRequest(mirrorPayload({ input }))).json()).resolves.toMatchObject(
          {
            cost: 0,
          }
        );
        await drainBackgroundTasks();
        await expect((await decideRequest(mirrorPayload({ input }))).json()).resolves.toMatchObject(
          {
            cost: 0,
          }
        );
        await expectClassifierUsage(
          input as NormalizedClassifierInput,
          'speculative',
          classifierResult.cost ?? 0,
          {},
          result === 'success' ? 'coalesced' : 'standalone'
        );
        expect(classifyNormalizedInput).toHaveBeenCalledTimes(result === 'success' ? 1 : 3);
      }
    );

    it('bills a speculative failure on a miss exactly once', async () => {
      mockStoredConversation();
      const cache = Promise.withResolvers<TestConversationState>();
      cacheReadConversationState.mockReturnValueOnce(cache.promise);
      classifyNormalizedInput.mockRejectedValueOnce(
        new ClassifierRunError('Invalid classification', {
          cost: classifierResult.cost,
          classifierModel,
          failureStage: 'invalid_response',
        })
      );
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const pending = decideRequest(
        mirrorPayload({ input: { ...normalizedInput, messageCount: 2 } })
      );
      try {
        await vi.waitFor(() => expect(classifyNormalizedInput).toHaveBeenCalledTimes(1));
        await new Promise<void>(resolve => setImmediate(resolve));
      } finally {
        cache.resolve(conversationState());
      }
      await expect((await pending).json()).resolves.toEqual({
        cost: 0,
        decision: null,
        classifierResult: null,
      });
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('"classification":"speculative"')
      );
      await expectClassifierUsage(
        { ...normalizedInput, messageCount: 2 } as NormalizedClassifierInput,
        'speculative',
        classifierResult.cost ?? 0
      );
      expect(cachePutEntry).not.toHaveBeenCalled();
      classifyNormalizedInput.mockRejectedValueOnce(new Error('unbilled failure'));
      await expect(
        (
          await decideRequest(mirrorPayload({ input: { ...normalizedInput, messageCount: 2 } }))
        ).json()
      ).resolves.toMatchObject({ cost: 0 });
      await expectClassifierUsage(
        { ...normalizedInput, messageCount: 2 } as NormalizedClassifierInput,
        'speculative',
        classifierResult.cost ?? 0
      );
    });
  });

  it.each([
    { path: 'sync', messageCount: 3 },
    { path: 'speculative', messageCount: 1 },
    { path: 'background', messageCount: 3 },
  ])('applies the policy to the $path classifier call', async ({ path, messageCount }) => {
    if (path === 'background') {
      mockStoredConversation().set('sticky', {
        model: 'google/gemini-2.5-flash-lite',
        variant: null,
        routeKey: 'implementation/feature_development',
      });
    }
    const classifierProvider = { data_collection: 'deny', zdr: true };
    const input = { ...normalizedInput, messageCount };

    const denied = await decideRequest(
      mirrorPayload({ input, classifierProvider, allowedClassifiers: {} })
    );
    await expect(denied.json()).resolves.toMatchObject({
      decision: path === 'background' ? { model: 'google/gemini-2.5-flash-lite' } : null,
      classifierResult: null,
    });
    await drainBackgroundTasks();
    expect(classifyNormalizedInput).not.toHaveBeenCalled();
    expect(cacheRecordClassifierUsage).not.toHaveBeenCalled();
    expect(writeDataPoint).toHaveBeenCalledTimes(1);
    expect(writeDataPoint).toHaveBeenCalledWith(
      expect.objectContaining({ blobs: expect.arrayContaining(['policy_denied']) })
    );

    const allowedClassifiers = {
      'typesafe/jev-1.13': { model: 'typesafe/jev-1.13', only: ['typesafe'] },
    };
    const response = await decideRequest(
      mirrorPayload({ input, classifierProvider, allowedClassifiers })
    );
    expect(response.status).toBe(200);
    await drainBackgroundTasks();

    expect(classifyNormalizedInput).toHaveBeenCalledTimes(1);
    expect(classifyNormalizedInput).toHaveBeenCalledWith(
      env,
      input,
      expect.any(String),
      executionCtx,
      { ...classifierProvider, only: ['typesafe'] },
      path === 'background' ? undefined : expect.any(Number)
    );
  });

  describe('with an inference region', () => {
    const MODEL = 'google/gemini-decision-2';
    const regionalPolicy = {
      classifierProvider: { data_collection: 'deny' },
      allowedClassifiers: {},
      regionalClassifiers: {
        region: 'eu',
        models: { [MODEL]: { model: MODEL, only: ['vertex'] } },
      },
    };
    const choice = (value: string) => ({
      type: 'choice',
      choice: value,
      confidence: 0.9,
      probabilities: { [value]: 1 },
    });
    const vercelAnswer = () =>
      Response.json({
        answers: {
          routeKey: choice('implementation/feature_development'),
          contextComplexity: choice('medium'),
          reasoningComplexity: choice('medium'),
          riskLevel: choice('low'),
          executionMode: choice('code_change'),
          requiresTools: { type: 'noul', noul: 1 },
        },
        provider_metadata: {
          gateway: { cost: '0', marketCost: '0.00004', routing: { finalProvider: 'vertex' } },
        },
      });

    beforeEach(() => {
      configGet.mockImplementation(async key =>
        key === 'regional_classifier_model' ? MODEL : null
      );
    });

    const paths = [
      { path: 'sync', messageCount: 3 },
      { path: 'speculative', messageCount: 1 },
      { path: 'background', messageCount: 3 },
    ];

    function storeSticky(path: string) {
      const store = mockStoredConversation();
      if (path === 'background') {
        store.set('sticky', {
          model: 'google/gemini-2.5-flash-lite',
          variant: null,
          routeKey: 'implementation/feature_development',
        });
      }
    }

    it.each(paths)(
      'classifies the $path call in the region only',
      async ({ path, messageCount }) => {
        storeSticky(path);
        regionalClassifierKey = 'vck-test';
        cachePutConversationState.mockResolvedValue(true);
        globalThis.fetch = mockedFetch.mockReset().mockImplementation(async () => vercelAnswer());

        const response = await decideRequest(
          mirrorPayload({ input: { ...normalizedInput, messageCount }, ...regionalPolicy })
        );
        await expect(response.json()).resolves.toMatchObject({
          decision: { model: 'google/gemini-2.5-flash-lite' },
        });
        await drainBackgroundTasks();

        expect(classifyNormalizedInput).not.toHaveBeenCalled();
        expect(mockedFetch).toHaveBeenCalledTimes(1);
        const [url, init] = mockedFetch.mock.calls[0];
        expect(url).toBe('https://ai-gateway.vercel.sh/typesafe/v1/systemone');
        expect(JSON.parse(init?.body as string).providerOptions.gateway).toEqual({
          only: ['vertex'],
          inferenceRegion: { scope: 'zone', geoRegion: 'eu' },
          disallowPromptTraining: true,
        });
        expect(cacheRecordClassifierUsage).not.toHaveBeenCalled();
        // The cache key names the classifier that ran, so another organization cannot share it.
        expect(cachePutConversationState).toHaveBeenCalledWith(
          expect.stringContaining(`:${MODEL}:`),
          expect.anything(),
          expect.anything(),
          expect.anything(),
          expect.objectContaining({
            core: expect.objectContaining({ provider: 'vercel', cost: 40 }),
            metadata: expect.objectContaining({ inference_region: 'eu' }),
          })
        );
      }
    );

    it.each(paths)('behaves like a denied classifier without the key ($path)', async run => {
      storeSticky(run.path);
      globalThis.fetch = mockedFetch.mockReset();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const response = await decideRequest(
        mirrorPayload({
          input: { ...normalizedInput, messageCount: run.messageCount },
          ...regionalPolicy,
        })
      );
      await expect(response.json()).resolves.toMatchObject({
        decision: run.path === 'background' ? { model: 'google/gemini-2.5-flash-lite' } : null,
        classifierResult: null,
      });
      await drainBackgroundTasks();

      expect(mockedFetch).not.toHaveBeenCalled();
      expect(classifyNormalizedInput).not.toHaveBeenCalled();
      expect(cacheRecordClassifierUsage).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
      expect(writeDataPoint).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ blobs: expect.arrayContaining(['policy_denied']) })
      );
    });

    it('previews in the region with the key and refuses without it', async () => {
      const { classifierProvider, ...classifiers } = regionalPolicy;
      const payload = { ...previewPayload('efficient'), classifierProvider, ...classifiers };
      globalThis.fetch = mockedFetch.mockReset().mockImplementation(async () => vercelAnswer());

      const refused = await previewRequest(payload);
      expect(refused.status).toBe(403);
      expect(mockedFetch).not.toHaveBeenCalled();

      regionalClassifierKey = 'vck-test';
      const served = await previewRequest(payload);
      expect(served.status).toBe(200);
      expect(mockedFetch).toHaveBeenCalledTimes(1);
      expect(classifyNormalizedInput).not.toHaveBeenCalled();
    });

    it('classifies nothing until an admin sets the regional classifier', async () => {
      configGet.mockResolvedValue(null);
      regionalClassifierKey = 'vck-test';
      globalThis.fetch = mockedFetch.mockReset();
      const response = await decideRequest(mirrorPayload(regionalPolicy));
      await expect(response.json()).resolves.toMatchObject({ decision: null });
      await drainBackgroundTasks();
      expect(mockedFetch).not.toHaveBeenCalled();
      expect(classifyNormalizedInput).not.toHaveBeenCalled();
    });

    it('sets, reports and clears the regional classifier without touching the override', async () => {
      const stored = new Map<string, string>();
      configGet.mockImplementation(async key => stored.get(key) ?? null);
      configPut.mockImplementation(async (key, value) => void stored.set(key, value));
      configDelete.mockImplementation(async key => void stored.delete(key));
      const put = async (regionalModel: string | null) => {
        const response = await request('/admin/classifier-model', {
          method: 'PUT',
          headers: {
            authorization: 'Bearer classifier-token',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ regionalModel }),
        });
        expect(response.status).toBe(200);
        return response.json();
      };

      regionalClassifierKey = 'vck-test';
      await expect(put(MODEL)).resolves.toMatchObject({
        override: null,
        regional: { model: MODEL, keyConfigured: true },
      });
      expect([...stored]).toEqual([['regional_classifier_model', MODEL]]);
      configGet.mockResolvedValue(null);
      await expect(put(MODEL)).resolves.toMatchObject({ regional: { model: MODEL } });
      regionalClassifierKey = undefined;
      await expect(put(null)).resolves.toMatchObject({
        regional: { model: null, keyConfigured: false },
      });
      expect(stored.size).toBe(0);
    });
  });

  it('refuses a data policy it does not understand instead of classifying without it', async () => {
    const response = await decideRequest(
      mirrorPayload({ classifierProvider: { data_collection: 'deny', region: 'eu' } })
    );
    expect(response.status).toBe(400);
    expect(classifyNormalizedInput).not.toHaveBeenCalled();
  });

  it('returns the incumbent immediately, refreshes the next route, and bills background cost once', async () => {
    mockStoredConversation();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const classifierResult = {
      ...mockClassifierResult,
      classifierModel: 'typesafe/jev-1.13',
    } as ClassifierRunResult;
    classifyNormalizedInput.mockResolvedValue(classifierResult);
    const first = await decideRequest(mirrorPayload());
    await expect(first.json()).resolves.toMatchObject({
      cost: 0,
      decision: {
        model: 'google/gemini-2.5-flash-lite',
        routing: { labelSource: 'fresh', switched: null },
      },
      classifierResult: { classification: mockClassification },
    });
    await drainBackgroundTasks();

    const backgroundClassifier = Promise.withResolvers<ClassifierRunResult>();
    classifyNormalizedInput.mockReturnValueOnce(backgroundClassifier.promise);
    const secondPayload = mirrorPayload({
      input: { ...normalizedInput, userPromptPrefix: 'Design the system next.' },
    });
    let secondResponse: Response | undefined;
    const second = Promise.resolve(decideRequest(secondPayload)).then(response => {
      secondResponse = response;
      return response;
    });
    try {
      await vi.waitFor(() => expect(secondResponse).toBeDefined());
      await expect((await second).json()).resolves.toMatchObject({
        cost: 0,
        decision: {
          model: 'google/gemini-2.5-flash-lite',
          taskType: 'implementation',
          subtaskType: 'feature_development',
          sticky: false,
          routing: { labelSource: 'sticky', switched: false },
        },
        classifierResult: null,
      });
    } finally {
      backgroundClassifier.resolve({
        ...classifierResult,
        classification: {
          ...classifierResult.classification,
          taskType: 'planning_design',
          subtaskType: 'system_design',
        },
      });
      await second;
      await drainBackgroundTasks();
    }
    const backgroundLog = logSpy.mock.calls
      .map(([message]) => JSON.parse(String(message)))
      .find(entry => entry.classification === 'background');
    expect(backgroundLog).toMatchObject({
      event: 'auto_routing_decision',
      decidedModel: 'anthropic/claude-sonnet-4.6',
      timings: { classifierMs: expect.any(Number), totalMs: expect.any(Number) },
    });

    const thirdClassifier = Promise.withResolvers<ClassifierRunResult>();
    classifyNormalizedInput.mockReturnValueOnce(thirdClassifier.promise);
    let thirdResponse: Response | undefined;
    const third = Promise.resolve(
      decideRequest(
        mirrorPayload({
          input: { ...normalizedInput, userPromptPrefix: 'Continue the system design.' },
        })
      )
    ).then(response => {
      thirdResponse = response;
      return response;
    });
    try {
      await vi.waitFor(() => expect(thirdResponse).toBeDefined());
      await expect((await third).json()).resolves.toMatchObject({
        cost: 0,
        decision: {
          model: 'anthropic/claude-sonnet-4.6',
          taskType: 'planning_design',
          subtaskType: 'system_design',
          sticky: false,
          switchReason: null,
          routing: { labelSource: 'sticky', switched: false },
        },
        classifierResult: null,
      });
    } finally {
      thirdClassifier.resolve({ ...classifierResult, cost: 0 });
      await third;
      await drainBackgroundTasks();
    }
    await expect((await decideRequest(secondPayload)).json()).resolves.toMatchObject({
      cost: 0,
      decision: {
        model: 'anthropic/claude-sonnet-4.6',
        switchReason: null,
        routing: { labelSource: 'cached', switched: false },
      },
      classifierResult: { classification: { taskType: 'planning_design' } },
    });
  });

  it.each([
    ['org', 'best_accuracy', 'cheapest', 'org'],
    ['user', null, 'cheapest', 'user'],
    ['platform default', null, null, 'default'],
  ] as const)('reports a mode set by the %s', async (_, orgMode, userMode, source) => {
    modeConfigGet.mockImplementation((key: string) => ({
      getMode: vi.fn(async () =>
        key === 'org:org-1' ? orgMode : key === 'user:user-1' ? userMode : null
      ),
    }));
    const configured = orgMode ?? userMode ?? 'cost_per_accuracy';
    const body = (await (
      await decideRequest(mirrorPayload({ organizationId: 'org-1' }))
    ).json()) as { decision: { routing: { mode: unknown } } };
    expect(body.decision.routing.mode).toEqual({
      configured,
      source,
      effective: configured,
      override: null,
    });
  });

  it.each(['efficient', 'frontier'] as const)(
    'reports a %s cached keep with its classification and an immediate sticky keep without one',
    async router => {
      const sticky = {
        model: 'google/gemini-2.5-flash-lite',
        variant: null,
        routeKey: 'implementation/feature_development',
      };
      cacheReadConversationState.mockResolvedValueOnce(
        conversationState(mockClassification, sticky)
      );
      await expect((await decideRequest(mirrorPayload({ router }))).json()).resolves.toMatchObject({
        decision: { model: sticky.model, routing: { labelSource: 'cached', switched: false } },
        classifierResult: { classification: mockClassification },
      });

      const store = mockStoredConversation();
      store.set('sticky', sticky);
      classifyNormalizedInput.mockRejectedValue(new Error('classifier unavailable'));
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const unseen = { ...normalizedInput, userPromptPrefix: 'A prompt with no stored label.' };
      await expect(
        (await decideRequest(mirrorPayload({ router, input: unseen }))).json()
      ).resolves.toMatchObject({
        decision: {
          model: sticky.model,
          routing: {
            labelSource: 'sticky',
            switched: false,
            mode: { configured: 'cost_per_accuracy', source: 'default' },
            freshPick: { model: expect.any(String) },
            candidateCount: expect.any(Number),
          },
        },
        classifierResult: null,
      });
      await drainBackgroundTasks();
    }
  );

  it.each(['efficient', 'frontier'] as const)(
    'reports a %s switch with the reason from the same engine comparison',
    async router => {
      const store = mockStoredConversation();
      store.set('sticky', { model: 'retired/model', variant: null, routeKey: null });
      const response = await decideRequest(mirrorPayload({ router }));
      const body = (await response.json()) as {
        decision: { model: string; switchReason: unknown; routing: Record<string, unknown> };
      };
      expect(body.decision.model).not.toBe('retired/model');
      expect(body.decision.switchReason).toBe('threshold');
      expect(body.decision.routing).toMatchObject({
        labelSource: 'fresh',
        switched: true,
        freshPick: { model: body.decision.model },
      });
    }
  );

  it.each(['sync', 'background', 'billed-failure'] as const)(
    'posts one classifier usage event on the %s path without another session turn',
    async path => {
      const store = mockStoredConversation();
      if (path === 'background') {
        store.set('sticky', {
          model: 'google/gemini-2.5-flash-lite',
          variant: null,
          routeKey: 'implementation/feature_development',
        });
      }
      if (path === 'billed-failure') {
        classifyNormalizedInput.mockRejectedValueOnce(
          new ClassifierRunError('Invalid classification', {
            cost: mockClassifierResult.cost,
            classifierModel: mockClassifierResult.classifierModel,
            failureStage: 'invalid_response',
          })
        );
      }
      const response = await decideRequest(mirrorPayload());
      await expect(response.json()).resolves.toMatchObject({ cost: 0 });
      await drainBackgroundTasks();
      expect(classifyNormalizedInput).toHaveBeenCalledTimes(1);
      const classifierBudgetMs = classifyNormalizedInput.mock.calls[0]?.[5];
      if (path === 'background') {
        expect(classifierBudgetMs).toBeUndefined();
      } else {
        expect(classifierBudgetMs).toBeGreaterThanOrEqual(500);
      }
      const coalesced = path !== 'billed-failure';
      if (coalesced) {
        expect(cacheRecordClassifierUsage).not.toHaveBeenCalled();
        expect(cachePutConversationState).toHaveBeenCalled();
      } else {
        expect(cacheRecordClassifierUsage).toHaveBeenCalledTimes(1);
      }
      expect(mockedFetch).toHaveBeenCalledTimes(1);
      const usage = coalesced
        ? cachePutConversationState.mock.calls.at(-1)?.[4]
        : cacheRecordClassifierUsage.mock.calls[0]?.[0];
      expect(UsageRecordRequestSchema.parse(usage)).toMatchObject({
        core: {
          id: expect.any(String),
          kilo_user_id: 'user-1',
          model: 'auto-routing/classifier',
          cost: Math.round(mockClassifierResult.cost * 1_000_000),
        },
        posthog_distinct_id: null,
      });
      const body = mockedFetch.mock.calls[0]?.[1]?.body;
      if (typeof body !== 'string') throw new Error('Expected serialized usage body');
      expect(JSON.parse(body)).toEqual(
        toUsageRecordWireBody(UsageRecordRequestSchema.parse(usage))
      );
      const headers = new Headers(mockedFetch.mock.calls[0]?.[1]?.headers);
      expect(headers.get('authorization')).toBe('Bearer sts-web:usage.classifier.record');
      expect(headers.has('x-internal-api-key')).toBe(false);
    }
  );

  it('preserves one usage id per sync and background call through actual DO alarm retries', async () => {
    const entries = new Map<string, unknown>();
    let alarm: number | null = null;
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const storage = {
      get: async (key: string | string[]) =>
        Array.isArray(key)
          ? new Map(key.filter(item => entries.has(item)).map(item => [item, entries.get(item)]))
          : entries.get(key),
      put: async (key: string | Record<string, unknown>, value?: unknown) => {
        if (typeof key === 'string') entries.set(key, value);
        else {
          for (const [entryKey, entryValue] of Object.entries(key)) {
            entries.set(entryKey, entryValue);
          }
        }
      },
      delete: async (keys: string | string[]) => {
        for (const key of Array.isArray(keys) ? keys : [keys]) entries.delete(key);
      },
      list: async () => new Map(entries),
      getAlarm: async () => alarm,
      setAlarm: async (time: number) => {
        alarm = time;
      },
    };
    const cacheDO = new AutoRoutingDecisionCacheDO(
      {
        storage,
        waitUntil: (promise: Promise<unknown>) => {
          backgroundTasks.push(promise);
        },
      } as unknown as DurableObjectState,
      env as unknown as Env
    );
    cacheReadConversationState.mockImplementation((key: string) =>
      cacheDO.readConversationState(key)
    );
    cachePutEntry.mockImplementation(
      (key: string, value: Parameters<AutoRoutingDecisionCacheDO['putEntry']>[1]) =>
        cacheDO.putEntry(key, value)
    );
    cachePutStickyDecision.mockImplementation(
      (value: Parameters<AutoRoutingDecisionCacheDO['putStickyDecision']>[0], generation: number) =>
        cacheDO.putStickyDecision(value, generation)
    );
    cachePutConversationState.mockImplementation(
      (
        key: string,
        value: Parameters<AutoRoutingDecisionCacheDO['putConversationState']>[1],
        sticky: Parameters<AutoRoutingDecisionCacheDO['putConversationState']>[2],
        generation: number,
        usageOrCapability?: Parameters<AutoRoutingDecisionCacheDO['putConversationState']>[4],
        capability?: string
      ) =>
        cacheDO.putConversationState(key, value, sticky, generation, usageOrCapability, capability)
    );
    cacheRecordClassifierUsage.mockImplementation((usage: UsageRecordRequest) =>
      cacheDO.recordClassifierUsage(usage)
    );

    const deliveries: UsageRecordRequest[] = [];
    const attempts = new Map<string, number>();
    mockedFetch.mockImplementation(async (_url, init) => {
      const body = init?.body;
      if (typeof body !== 'string') throw new Error('Expected serialized usage body');
      const usage = UsageRecordRequestSchema.parse(JSON.parse(body));
      deliveries.push(usage);
      const attempt = (attempts.get(usage.core.id) ?? 0) + 1;
      attempts.set(usage.core.id, attempt);
      if (attempt === 1) return new Response(null, { status: 503 });
      return Response.json({
        status: 'recorded',
        result: {
          usageId: usage.core.id,
          createdAt: usage.core.created_at,
          newMicrodollarsUsed: usage.core.cost,
        },
      });
    });
    const runAlarm = async () => {
      if (alarm === null) throw new Error('Expected a usage retry alarm');
      now = alarm;
      alarm = null;
      await cacheDO.alarm();
    };
    const classifierModel = await getClassifierModel(env as unknown as Env);
    classifyNormalizedInput.mockResolvedValueOnce({
      ...mockClassifierResult,
      classifierModel,
      cost: 0.000013,
    });
    const sync = await decideRequest(mirrorPayload());
    await expect(sync.json()).resolves.toMatchObject({ cost: 0 });
    await drainBackgroundTasks();
    expect(deliveries).toHaveLength(1);
    expect([...entries.keys()].filter(key => key.startsWith('usage:'))).toHaveLength(1);
    await runAlarm();
    expect(deliveries).toHaveLength(2);
    expect(deliveries[1]).toEqual(deliveries[0]);
    expect([...entries.keys()].filter(key => key.startsWith('usage:'))).toHaveLength(0);

    classifyNormalizedInput.mockResolvedValueOnce({
      ...mockClassifierResult,
      classifierModel,
      cost: 0.000029,
    });
    const nextTurn = mirrorPayload({
      input: { ...normalizedInput, userPromptPrefix: 'A different session turn' },
    });
    const background = await decideRequest(nextTurn);
    await expect(background.json()).resolves.toMatchObject({ cost: 0, classifierResult: null });
    await drainBackgroundTasks();
    expect(deliveries).toHaveLength(3);
    await runAlarm();
    expect(deliveries).toHaveLength(4);
    expect(deliveries[3]).toEqual(deliveries[2]);
    expect([...entries.keys()].filter(key => key.startsWith('usage:'))).toHaveLength(0);

    const repeated = await decideRequest(nextTurn);
    await expect(repeated.json()).resolves.toMatchObject({
      cost: 0,
      classifierResult: { classification: mockClassification },
    });
    await drainBackgroundTasks();
    expect(classifyNormalizedInput).toHaveBeenCalledTimes(2);
    expect(cacheRecordClassifierUsage).not.toHaveBeenCalled();
    expect(deliveries).toHaveLength(4);
    expect(attempts.size).toBe(2);
    expect([...attempts.values()]).toEqual([2, 2]);
    for (const cost of [13, 29]) {
      const ids = new Set(
        deliveries.filter(usage => usage.core.cost === cost).map(usage => usage.core.id)
      );
      expect(ids.size).toBe(1);
    }
  });

  it('keeps in-flight classification in waitUntil and bills without consuming the decide response', async () => {
    const classifier = Promise.withResolvers<ClassifierRunResult>();
    classifyNormalizedInput.mockReturnValueOnce(classifier.promise);
    const pending = decideRequest(mirrorPayload());
    try {
      await vi.waitFor(() => expect(classifyNormalizedInput).toHaveBeenCalledTimes(1));
      expect(backgroundTasks.length).toBeGreaterThan(0);
    } finally {
      classifier.resolve(mockClassifierResult as ClassifierRunResult);
      await pending;
      await drainBackgroundTasks();
    }
    expect(cacheRecordClassifierUsage).not.toHaveBeenCalled();
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(cachePutConversationState).toHaveBeenCalledWith(
      expect.any(String),
      expect.anything(),
      expect.anything(),
      expect.any(Number),
      expect.objectContaining({
        core: expect.objectContaining({ model: 'auto-routing/classifier' }),
      })
    );
  });

  it('leaves the sticky route unchanged when background classification fails without usage', async () => {
    const store = mockStoredConversation();
    const sticky = {
      model: 'google/gemini-2.5-flash-lite',
      variant: null,
      routeKey: 'implementation/feature_development',
    };
    store.set('sticky', sticky);
    classifyNormalizedInput.mockRejectedValue(new Error('classifier unavailable'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const response = await decideRequest(mirrorPayload());
    await expect(response.json()).resolves.toMatchObject({
      cost: 0,
      decision: { model: sticky.model },
      classifierResult: null,
    });
    await drainBackgroundTasks();
    expect(store.get('sticky')).toEqual(sticky);
    await expect((await decideRequest(mirrorPayload())).json()).resolves.toMatchObject({
      cost: 0,
      decision: { model: sticky.model },
      classifierResult: null,
    });
    await drainBackgroundTasks();
    expect(cacheRecordClassifierUsage).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('"event":"auto_routing_background_classify_failed"')
    );
  });

  it('records deferred sync classifier usage when routing fails before the cache write', async () => {
    mockStoredConversation();
    computeDecisionControl.calls = 0;
    computeDecisionControl.throwOnCall = 1;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const response = await decideRequest(mirrorPayload());
    await expect(response.json()).resolves.toMatchObject({
      cost: 0,
      decision: null,
      classifierResult: null,
    });
    await drainBackgroundTasks();
    expect(cachePutConversationState).not.toHaveBeenCalled();
    expect(cacheRecordClassifierUsage).toHaveBeenCalledTimes(1);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });

  it('records deferred background classifier usage when routing fails before the cache write', async () => {
    const store = mockStoredConversation();
    store.set('sticky', {
      model: 'google/gemini-2.5-flash-lite',
      variant: null,
      routeKey: 'implementation/feature_development',
    });
    computeDecisionControl.calls = 0;
    computeDecisionControl.throwOnCall = 2;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const response = await decideRequest(mirrorPayload());
    await expect(response.json()).resolves.toMatchObject({
      cost: 0,
      classifierResult: null,
    });
    await drainBackgroundTasks();
    expect(cachePutConversationState).not.toHaveBeenCalled();
    expect(cacheRecordClassifierUsage).toHaveBeenCalledTimes(1);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });

  it('records deferred speculative classifier usage when a cache-hit decision fails', async () => {
    const classifier = Promise.withResolvers<ClassifierRunResult>();
    classifyNormalizedInput.mockReturnValueOnce(classifier.promise);
    cacheReadConversationState.mockResolvedValueOnce(conversationState(mockClassification));
    computeDecisionControl.calls = 0;
    computeDecisionControl.throwOnCall = 1;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const response = await decideRequest(
      mirrorPayload({
        input: {
          ...normalizedInput,
          messageCount: 1,
          userPromptPrefix: 'A fresh cache-hit turn.',
        },
      })
    );
    expect(response.status).toBe(500);
    expect(cacheRecordClassifierUsage).not.toHaveBeenCalled();
    classifier.resolve(mockClassifierResult as ClassifierRunResult);
    await drainBackgroundTasks();
    expect(cachePutConversationState).not.toHaveBeenCalled();
    expect(cacheRecordClassifierUsage).toHaveBeenCalledTimes(1);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });

  it.each(['sync', 'background'] as const)(
    'writes conversation state when usage construction throws on the %s path',
    async path => {
      const store = mockStoredConversation();
      if (path === 'background') {
        store.set('sticky', {
          model: 'google/gemini-2.5-flash-lite',
          variant: null,
          routeKey: 'implementation/feature_development',
        });
      }
      const originalDigest = crypto.subtle.digest.bind(crypto.subtle);
      let usageDigestFailed = false;
      vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (algorithm, data) => {
        const text = new TextDecoder().decode(data);
        if (!usageDigestFailed && text.startsWith('["efficient",')) {
          usageDigestFailed = true;
          throw new Error('digest unavailable');
        }
        return originalDigest(algorithm, data);
      });
      const response = await decideRequest(mirrorPayload());
      await expect(response.json()).resolves.toMatchObject({ cost: 0 });
      await drainBackgroundTasks();
      expect(cachePutConversationState).toHaveBeenCalled();
      expect(cacheRecordClassifierUsage).toHaveBeenCalledTimes(1);
      expect(mockedFetch).toHaveBeenCalledTimes(1);
    }
  );

  it('bills a paid background failure immediately and never bills it on a later turn', async () => {
    const store = mockStoredConversation();
    store.set('sticky', {
      model: 'google/gemini-2.5-flash-lite',
      variant: null,
      routeKey: 'implementation/feature_development',
    });
    const cost = 0.03;
    classifyNormalizedInput.mockRejectedValueOnce(
      new ClassifierRunError('Invalid classification', {
        cost,
        classifierModel: mockClassifierResult.classifierModel,
        failureStage: 'invalid_response',
      })
    );
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect((await decideRequest(mirrorPayload())).json()).resolves.toMatchObject({ cost: 0 });
    await drainBackgroundTasks();
    expect(cacheRecordClassifierUsage).toHaveBeenCalledTimes(1);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    classifyNormalizedInput.mockRejectedValue(new Error('unbilled failure'));
    await expect((await decideRequest(mirrorPayload())).json()).resolves.toMatchObject({ cost: 0 });
    await drainBackgroundTasks();
    await expect((await decideRequest(mirrorPayload())).json()).resolves.toMatchObject({ cost: 0 });
    await drainBackgroundTasks();
    expect(cacheRecordClassifierUsage).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    'orders background sticky writes by request start time (equal timestamps: %s)',
    async equalTimestamps => {
      const olderStartedAt = Date.now();
      const now = vi.spyOn(Date, 'now').mockReturnValue(olderStartedAt);
      const store = mockStoredConversation();
      store.set('sticky', {
        model: 'google/gemini-2.5-flash-lite',
        variant: null,
        routeKey: 'implementation/feature_development',
      });
      const older = Promise.withResolvers<ClassifierRunResult>();
      classifyNormalizedInput.mockReturnValueOnce(older.promise);
      await decideRequest(
        mirrorPayload({
          input: { ...normalizedInput, userPromptPrefix: 'Turn A' },
        })
      );
      const olderTasks = backgroundTasks.splice(0);
      classifyNormalizedInput.mockResolvedValueOnce({
        ...mockClassifierResult,
        classification: {
          ...mockClassification,
          taskType: 'planning_design',
          subtaskType: 'system_design',
        },
      });
      now.mockReturnValue(olderStartedAt + (equalTimestamps ? 0 : 1));
      await decideRequest(
        mirrorPayload({
          input: { ...normalizedInput, userPromptPrefix: 'Turn B' },
        })
      );
      await drainBackgroundTasks();
      const newerSticky = store.get('sticky');
      expect(newerSticky).toMatchObject({ routeKey: 'planning_design/system_design' });
      older.resolve(mockClassifierResult as ClassifierRunResult);
      await Promise.all(olderTasks);
      if (equalTimestamps) {
        expect(store.get('sticky')).toMatchObject({
          routeKey: 'implementation/feature_development',
        });
      } else {
        expect(store.get('sticky')).toEqual(newerSticky);
      }
      expect(cachePutStickyDecision.mock.calls.map(([, generation]) => generation)).toEqual([
        olderStartedAt + (equalTimestamps ? 0 : 1),
        olderStartedAt,
      ]);
      await drainBackgroundTasks();
      expect(cacheRecordClassifierUsage).not.toHaveBeenCalled();
    }
  );

  it('keeps the session on the incumbent model when the taxonomy route changes', async () => {
    const store = new Map<string, unknown>();
    cacheReadConversationState.mockImplementation(async (key: string) =>
      conversationState(store.get(key) ?? null, store.get('sticky') ?? null)
    );
    cachePutEntry.mockImplementation(async (key: string, value: unknown) => {
      store.set(key, value);
    });

    classifyNormalizedInput.mockResolvedValueOnce({
      ...mockClassifierResult,
      classification: {
        ...mockClassification,
        taskType: 'planning_design',
        subtaskType: 'system_design',
      },
    });
    const first = await decideRequest(mirrorPayload());
    expect(first.status).toBe(200);
    await expect(first.json()).resolves.toMatchObject({
      decision: {
        model: 'anthropic/claude-sonnet-4.6',
        taskType: 'planning_design',
        subtaskType: 'system_design',
        sticky: false,
      },
    });
    await drainBackgroundTasks();
    store.set('sticky', { model: 'anthropic/claude-sonnet-4.6' });

    // The second turn (different prompt, same session) classifies to a cheaper route.
    // The fresh implementation pick is cheaper, but not by more than the switch-cost
    // factor, so the session keeps its incumbent.
    const second = await decideRequest(
      mirrorPayload({
        input: { ...normalizedInput, userPromptPrefix: 'Now a much easier follow-up.' },
      })
    );
    expect(second.status).toBe(200);
    await expect(second.json()).resolves.toMatchObject({
      decision: {
        model: 'anthropic/claude-sonnet-4.6',
        taskType: 'implementation',
        subtaskType: 'feature_development',
        sticky: true,
      },
    });
  });

  it('always logs decisions that switch away from the incumbent, marking them unsampled', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    // 0.99 >= the 0.01 default sample rate: a routine decision would be
    // dropped, but a real switch must always be observed.
    vi.spyOn(Math, 'random').mockReturnValue(0.99);
    cacheReadConversationState.mockResolvedValue(
      conversationState(null, { model: 'gone/model', routeKey: 'planning_design/system_design' })
    );

    const response = await decideRequest(mirrorPayload());

    expect(response.status).toBe(200);
    expect(logSpy).toHaveBeenCalledTimes(1);
    const [logMessage] = logSpy.mock.calls[0] ?? [];
    expect(JSON.parse(String(logMessage))).toMatchObject({
      event: 'auto_routing_decision',
      incumbentModel: 'gone/model',
      switched: true,
      switchReason: 'threshold',
      routeChanged: true,
      sampled: false,
    });
  });

  it('drops routine non-switch decisions outside the sample rate', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(Math, 'random').mockReturnValue(0.99);

    const response = await decideRequest(mirrorPayload());

    expect(response.status).toBe(200);
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('leaves routeChanged unknown for sticky entries written before routeKey existed', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(Math, 'random').mockReturnValue(0.99);
    cacheReadConversationState.mockResolvedValue(conversationState(null, { model: 'gone/model' }));

    const response = await decideRequest(mirrorPayload());

    expect(response.status).toBe(200);
    expect(logSpy).toHaveBeenCalledTimes(1);
    const [logMessage] = logSpy.mock.calls[0] ?? [];
    expect(JSON.parse(String(logMessage))).toMatchObject({
      switched: true,
      routeChanged: null,
    });
  });

  it('falls back to a machine-scoped conversation key without a session id', async () => {
    const response = await decideRequest(mirrorPayload({ sessionId: null }));

    expect(response.status).toBe(200);
    expect(cacheIdFromName).toHaveBeenCalledWith('efficient:user:user-1:machine:machine-1');
  });

  it('falls back to a content-fingerprint conversation key without session or machine ids', async () => {
    const response = await decideRequest(mirrorPayload({ sessionId: null, machineId: null }));

    expect(response.status).toBe(200);
    expect(cacheIdFromName).toHaveBeenCalledWith(
      expect.stringMatching(/^efficient:user:user-1:content:[0-9a-f]{16}$/)
    );
  });

  it('uses a zero cost when the classifier result has no usage cost', async () => {
    classifyNormalizedInput.mockResolvedValueOnce({
      cost: null,
      classification: mockClassification,
    });

    const response = await decideRequest(mirrorPayload());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ cost: 0 });
  });

  it('makes no decision when no routing table is published', async () => {
    benchmarkFetch.mockImplementation(async (url: string) => {
      if (String(url).includes('/admin/classifier-winner')) {
        return { ok: true, status: 200, json: async () => ({ winner: null }) };
      }
      return { ok: true, status: 200, json: async () => ({ table: null, publishedAt: null }) };
    });

    const response = await decideRequest(mirrorPayload());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      cost: 0,
      decision: null,
      classifierResult: { classification: mockClassification },
    });
    // A null decision must not overwrite the session's sticky model.
    expect(cachePutEntry).not.toHaveBeenCalledWith('sticky', expect.anything());
  });

  it('returns a null classifier result when the classifier request fails', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    classifyNormalizedInput.mockRejectedValueOnce(
      new ClassifierRunError('Classifier model returned invalid classification', {
        cost: 0.00000123,
        classifierModel: 'google/gemini-2.5-flash-lite',
        failureStage: 'invalid_response',
        schemaIssueSummary: ['taskType:invalid_value'],
      })
    );

    const routingTable = Promise.withResolvers<void>();
    configGet.mockImplementation(async (key: string) => {
      if (key === 'routing_table_v1') await routingTable.promise;
      return null;
    });
    const onUnhandled = vi.fn();
    process.on('unhandledRejection', onUnhandled);
    const pending = decideRequest(mirrorPayload({ sessionId: null, machineId: null }));
    try {
      await vi.waitFor(() => expect(classifyNormalizedInput).toHaveBeenCalledTimes(1));
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(onUnhandled).not.toHaveBeenCalled();
    } finally {
      routingTable.resolve();
      await pending;
      process.off('unhandledRejection', onUnhandled);
    }
    const response = await pending;

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      cost: 0,
      decision: null,
      classifierResult: null,
    });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const [logMessage] = warnSpy.mock.calls[0] ?? [];
    expect(typeof logMessage).toBe('string');
    expect(JSON.parse(String(logMessage))).toMatchObject({
      event: 'auto_routing_decision',
      status: 'classifier_error:invalid_response',
      cacheHit: false,
      reason: 'classifier_run_error',
      classifierModel: 'google/gemini-2.5-flash-lite',
      requestedModel: 'anthropic/claude-sonnet-4',
      apiKind: 'chat_completions',
      sessionId: null,
      classifierDurationMs: expect.any(Number),
      classifierCostCredits: 0.00000123,
      classifierFailureStage: 'invalid_response',
      classifierSchemaIssueSummary: ['taskType:invalid_value'],
      error: 'Classifier model returned invalid classification',
      stack: expect.any(String),
    });
    expect(writeDataPoint).toHaveBeenCalledWith({
      indexes: ['google/gemini-2.5-flash-lite'],
      blobs: [
        'google/gemini-2.5-flash-lite',
        'other',
        'classifier_error:invalid_response',
        '',
        '',
        '',
        '',
        '',
        '',
        'decision',
      ],
      doubles: [expect.any(Number), 0.00000123, -1, 0],
    });
  });

  it('rejects invalid JSON wrapper bodies', async () => {
    const response = await request('/decide', {
      method: 'POST',
      headers: {
        authorization: 'Bearer classifier-token',
        'content-type': 'application/json',
      },
      body: '{"input":',
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'Invalid JSON body' });
    expect(classifyNormalizedInput).not.toHaveBeenCalled();
    // Status-only writes fill every other slot with its empty sentinel; the
    // SQL queries rely on this exact layout.
    expect(writeDataPoint).toHaveBeenCalledWith({
      indexes: ['unknown'],
      blobs: ['unknown', '', 'invalid_json', '', '', '', '', '', '', 'decision'],
      doubles: [0, 0, -1, 0],
    });
  });

  it('rejects wrapper payloads missing required fields', async () => {
    const response = await decideRequest({ input: normalizedInput });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'Invalid classifier payload' });
    expect(classifyNormalizedInput).not.toHaveBeenCalled();
    expect(writeDataPoint).toHaveBeenCalledWith(
      expect.objectContaining({ blobs: expect.arrayContaining(['invalid_envelope']) })
    );
  });

  it('rejects wrapper payloads with malformed classifier inputs', async () => {
    const response = await decideRequest(mirrorPayload({ input: { apiKind: 'chat_completions' } }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'Invalid classifier payload' });
    expect(classifyNormalizedInput).not.toHaveBeenCalled();
  });

  it('rejects wrapper payloads with empty-string identity fields', async () => {
    // Identity fields are null-or-nonempty by contract; an empty string means
    // a gateway-side regression and rejects the whole payload.
    const response = await decideRequest(mirrorPayload({ sessionId: '' }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'Invalid classifier payload' });
    expect(classifyNormalizedInput).not.toHaveBeenCalled();
  });

  it('rejects requests without the backend bearer token', async () => {
    const response = await request('/decide', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(mirrorPayload()),
    });

    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('resource_metadata=');
    expect(classifyNormalizedInput).not.toHaveBeenCalled();
  });

  it('returns the override as the effective classifier model', async () => {
    configGet.mockImplementation(key =>
      Promise.resolve(key === 'classifier_model' ? 'google/gemini-2.5-flash-lite' : null)
    );

    const response = await request('/admin/classifier-model', {
      headers: { authorization: 'Bearer classifier-token' },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      model: 'google/gemini-2.5-flash-lite',
      override: 'google/gemini-2.5-flash-lite',
      benchmarkWinner: null,
      defaultModel: 'typesafe/jev-1.13',
      regional: {
        model: null,
        keyConfigured: false,
      },
    });
    expect(configGet).toHaveBeenCalledWith('classifier_model');
  });

  it('falls back to the benchmark winner when no override is set', async () => {
    configGet.mockImplementation(key =>
      Promise.resolve(
        key === CLASSIFIER_WINNER_KV_KEY
          ? JSON.stringify({
              engine: 'system-one',
              model: 'cloudflare/clef',
              runId: 'classifier-run-1',
              accuracy: 0.93,
              generatedAt: '2026-06-12T00:00:00.000Z',
            })
          : null
      )
    );

    const response = await request('/admin/classifier-model', {
      headers: { authorization: 'Bearer classifier-token' },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      model: 'cloudflare/clef',
      override: null,
      benchmarkWinner: 'cloudflare/clef',
      defaultModel: 'typesafe/jev-1.13',
      regional: {
        model: null,
        keyConfigured: false,
      },
    });
  });

  it('updates the classifier model override', async () => {
    const stored = new Map<string, string>();
    configGet.mockImplementation(key => Promise.resolve(stored.get(key) ?? null));
    configPut.mockImplementation((key, value) => {
      stored.set(key, value);
      return Promise.resolve();
    });

    const response = await request('/admin/classifier-model', {
      method: 'PUT',
      headers: {
        authorization: 'Bearer classifier-token',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'google/gemini-2.5-flash-lite:free' }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      model: 'google/gemini-2.5-flash-lite:free',
      override: 'google/gemini-2.5-flash-lite:free',
      benchmarkWinner: null,
      defaultModel: 'typesafe/jev-1.13',
      regional: {
        model: null,
        keyConfigured: false,
      },
    });
    expect(configPut).toHaveBeenCalledWith('classifier_model', 'google/gemini-2.5-flash-lite:free');
  });

  it('clears the override when model is null', async () => {
    const response = await request('/admin/classifier-model', {
      method: 'PUT',
      headers: {
        authorization: 'Bearer classifier-token',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: null }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      model: 'typesafe/jev-1.13',
      override: null,
      benchmarkWinner: null,
      defaultModel: 'typesafe/jev-1.13',
      regional: {
        model: null,
        keyConfigured: false,
      },
    });
    expect(configDelete).toHaveBeenCalledWith('classifier_model');
  });

  it('rejects an update that names both classifiers without changing either', async () => {
    const response = await request('/admin/classifier-model', {
      method: 'PUT',
      headers: {
        authorization: 'Bearer classifier-token',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: null, regionalModel: 'lab/regional' }),
    });
    expect(response.status).toBe(400);
    expect(configPut).not.toHaveBeenCalled();
    expect(configDelete).not.toHaveBeenCalled();
  });

  it('rejects blank classifier model updates', async () => {
    const response = await request('/admin/classifier-model', {
      method: 'PUT',
      headers: {
        authorization: 'Bearer classifier-token',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: '   ' }),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'Invalid classifier model' });
    expect(configPut).not.toHaveBeenCalled();
  });

  it('queries classifier analytics for a selected period', async () => {
    mockedFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          data: [
            {
              total_requests: 10,
              classified_requests: 8,
              cached_requests: 6,
              classifier_errors: 1,
              invalid_requests: 1,
              total_cost_credits: 0.0000123,
              avg_duration_ms: 123.4,
              p95_duration_ms: 456.7,
            },
          ],
        }),
        { status: 200 }
      )
    );
    mockedFetch
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: [
              { status: 'classified', requests: 8 },
              { status: 'classifier_error:invalid_schema', requests: 1 },
            ],
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: [{ task_type: 'implementation', requests: 5, avg_confidence: 0.9 }],
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: [
              {
                task_type: 'implementation',
                subtask_type: 'feature_development',
                requests: 4,
                avg_confidence: 0.88,
              },
            ],
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: [{ classifier_model: 'google/gemini-2.5-flash-lite', requests: 10 }],
          }),
          { status: 200 }
        )
      );

    const response = await request('/admin/classifier-analytics?period=24h', {
      headers: { authorization: 'Bearer classifier-token' },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      period: '24h',
      summary: {
        totalRequests: 10,
        classifiedRequests: 8,
        cachedRequests: 6,
        classifierErrors: 1,
        invalidRequests: 1,
        totalCostCredits: 0.0000123,
        avgDurationMs: 123.4,
        p95DurationMs: 456.7,
      },
      statusBreakdown: [
        { status: 'classified', requests: 8 },
        { status: 'classifier_error:invalid_schema', requests: 1 },
      ],
      taskTypeBreakdown: [{ taskType: 'implementation', requests: 5, avgConfidence: 0.9 }],
      taskSubtypeBreakdown: [
        {
          taskType: 'implementation',
          subtaskType: 'feature_development',
          requests: 4,
          avgConfidence: 0.88,
        },
      ],
      classifierModelBreakdown: [{ classifierModel: 'google/gemini-2.5-flash-lite', requests: 10 }],
    });
    expect(analyticsTokenGet).toHaveBeenCalled();
    expect(mockedFetch).toHaveBeenCalledWith(
      'https://api.cloudflare.com/client/v4/accounts/test-account-id/analytics_engine/sql',
      expect.objectContaining({
        method: 'POST',
        headers: { Authorization: 'Bearer analytics-token' },
      })
    );
    const summarySql = mockedFetch.mock.calls[0]?.[1]?.body as string;
    expect(summarySql).toContain("IF(blob3 = 'classified', 1, 0)");
    expect(summarySql).toContain('FROM auto_routing_classifier_metrics_v2');
    expect(summarySql).not.toContain('invalid_body');
    for (const [, init] of mockedFetch.mock.calls) {
      expect(init?.body).toContain("if(blob10 = 'classify_only', 0, 1) = 1");
      expect(init?.body).not.toContain("blob10 != 'classify_only'");
    }
  });

  it('returns empty analytics locally when the local Analytics Engine secret is absent', async () => {
    analyticsTokenGet.mockRejectedValue(new Error('Secret "O11Y_CF_AE_API_TOKEN" not found'));

    const response = await localRequest('/admin/classifier-analytics?period=1h', {
      headers: { authorization: 'Bearer classifier-token' },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      period: '1h',
      summary: {
        totalRequests: 0,
        classifiedRequests: 0,
        cachedRequests: 0,
        classifierErrors: 0,
        invalidRequests: 0,
        totalCostCredits: 0,
        avgDurationMs: 0,
        p95DurationMs: 0,
      },
      statusBreakdown: [],
      taskTypeBreakdown: [],
      taskSubtypeBreakdown: [],
      classifierModelBreakdown: [],
    });
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it('normalizes nullable Analytics Engine aggregate values', async () => {
    mockedFetch
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: [
              {
                total_requests: 0,
                classified_requests: 0,
                classifier_errors: 0,
                invalid_requests: 0,
                total_cost_credits: 0,
                avg_duration_ms: null,
                p95_duration_ms: null,
              },
            ],
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [] }), { status: 200 }));

    const response = await request('/admin/classifier-analytics?period=24h', {
      headers: { authorization: 'Bearer classifier-token' },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      summary: {
        avgDurationMs: 0,
        p95DurationMs: 0,
      },
    });
  });

  it('rejects malformed Analytics Engine responses', async () => {
    mockedFetch.mockResolvedValueOnce(new Response(JSON.stringify({ data: {} }), { status: 200 }));

    const response = await request('/admin/classifier-analytics?period=24h', {
      headers: { authorization: 'Bearer classifier-token' },
    });

    expect(response.status).toBe(500);
  });
});
