import { NextResponse } from 'next/server';
import { getGatewayUserFromAuth, resolveGatewayBearer } from './gateway-bearer';
import { handleAutoRoutingPreview, prepareAutoRoutingPreview } from './auto-routing-preview';
import { getDeferredRedisClient } from '@kilocode/web-shared/lib/redis';
import { fetchAutoRoutingPreview } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-decision';
import { evaluateClassifiers } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-classifier-policy';
import { deniedAutoRoutingModelIdsForMember } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-denied-models';
import { getConfiguredUnavailableModelIdSet } from '@kilocode/web-shared/lib/ai-gateway/unavailable-models';
import { getCachedRoutingTable } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-table-cache';
import { getBalanceAndOrgSettings } from '@kilocode/web-shared/lib/organizations/organization-usage';
import { resolveOpenRouterModelAlias } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import {
  AutoRoutingPreviewComparisonsSchema,
  AutoRoutingPreviewPublicResponseSchema,
  AutoRoutingPreviewResponseSchema,
  type AutoRoutingPreviewResponse,
} from '@kilocode/auto-routing-contracts';
import { gatewayAccountRateLimitRejection } from '@kilocode/web-shared/lib/ai-gateway/gateway-admission';
import { startBouncerDecide } from '@kilocode/web-shared/lib/bouncer/inference';
import { primeBouncerDecide } from '@kilocode/web-shared/lib/bouncer/client';

jest.mock('@kilocode/web-shared/lib/bouncer/client', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/bouncer/client'),
  primeBouncerDecide: jest.fn(),
}));

jest.mock('./gateway-bearer', () => ({
  getGatewayUserFromAuth: jest.fn(),
  resolveGatewayBearer: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/gateway-admission', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/ai-gateway/gateway-admission'),
  gatewayAccountRateLimitRejection: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/bouncer/inference', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/bouncer/inference'),
  startBouncerDecide: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ readDb: {} }));
jest.mock('@kilocode/web-shared/lib/redis', () => ({ getDeferredRedisClient: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-routing-decision', () => ({
  fetchAutoRoutingPreview: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-routing-table-cache', () => ({
  getCachedRoutingTable: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-routing-denied-models', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/ai-gateway/auto-routing-denied-models'),
  deniedAutoRoutingModelIdsForMember: jest.fn(),
  autoRoutingPolicyForCaller: jest.fn(async () => null),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-routing-classifier-policy', () => ({
  evaluateClassifiers: jest.fn(async () => ({ allowed: undefined, conclusive: true })),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/unavailable-models', () => ({
  getConfiguredUnavailableModelIdSet: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-usage', () => ({
  getBalanceAndOrgSettings: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache', () => ({
  resolveOpenRouterModelAlias: jest.fn(async (id: string) => id),
}));

const auth = jest.mocked(getGatewayUserFromAuth);
const resolveBearer = jest.mocked(resolveGatewayBearer);
const floodLimit = jest.mocked(gatewayAccountRateLimitRejection);
const decide = jest.mocked(startBouncerDecide);
const fetchPreview = jest.mocked(fetchAutoRoutingPreview);
const deniedForMember = jest.mocked(deniedAutoRoutingModelIdsForMember);
const getUnavailable = jest.mocked(getConfiguredUnavailableModelIdSet);
const getTable = jest.mocked(getCachedRoutingTable);
const getAccount = jest.mocked(getBalanceAndOrgSettings);
const getRedis = jest.mocked(getDeferredRedisClient);
const resolveModel = jest.mocked(resolveOpenRouterModelAlias);
const exec = jest.fn();
const expire = jest.fn(() => ({ exec }));
const incr = jest.fn(() => ({ expire }));
const organizationId = '00000000-0000-4000-8000-000000000001';
const policyTable = {
  version: 'bench-v1',
  generatedAt: '2026-12-01T00:00:00Z',
  minAccuracy: 0.7,
  switchCostFactor: 3,
  bestAccuracySwitchThreshold: 0.05,
  source: 'benchmark',
  routes: {
    'implementation/feature_development': [
      { model: 'fixture/blocked', accuracy: 0.8, avgCostUsd: 0.001, meetsThreshold: true },
    ],
  },
} satisfies NonNullable<Awaited<ReturnType<typeof getCachedRoutingTable>>>;

const responseFixture = {
  model: 'fixture/prediction',
  predictedVariant: 'high',
  taskType: 'implementation',
  subtaskType: 'feature_development',
  classifierAttributes: {
    contextComplexity: 'small',
    reasoningComplexity: 'low',
    riskLevel: 'low',
    executionMode: 'code_change',
    requiresTools: false,
  },
  comparisonContext: {
    tableVersion: 'bench-v1',
    tableGeneratedAt: '2026-12-01T00:00:00Z',
    minAccuracy: 0.8,
    eligibleCandidates: [
      {
        model: 'fixture/prediction',
        variant: 'high',
        accuracy: 0.8,
        avgCostUsd: 0.02,
        benchmarkRuns: 30,
      },
      {
        model: 'fixture/alternative',
        variant: null,
        accuracy: 0.7,
        avgCostUsd: 0,
        benchmarkRuns: null,
      },
    ],
    currentModel: null,
  },
} satisfies AutoRoutingPreviewResponse;

const measuredCurrent = {
  model: 'fixture/current',
  variant: null,
  accuracy: 0.9,
  avgCostUsd: 0.04,
  benchmarkRuns: 12,
} as const;

/** A worker that returns its numbers for the current model the gateway sent, when it has them. */
function workerMeasuring(...measured: { model: string; variant: string | null }[]) {
  fetchPreview.mockImplementation(async payload => {
    const sent = payload.currentModel;
    const current = sent
      ? (measured.find(pair => pair.model === sent.model && pair.variant === sent.variant) ?? null)
      : null;
    return {
      ...responseFixture,
      comparisonContext: {
        ...responseFixture.comparisonContext,
        currentModel: current && { ...measuredCurrent, ...current },
      },
    };
  });
}

function request(
  body: unknown = { prompt: 'Write a test', profile: 'frontier' },
  token = 'fixture'
) {
  return new Request('https://gateway.test/api/v1/auto-routing/preview', {
    method: 'POST',
    headers: token ? { authorization: `Bearer ${token}` } : {},
    body: JSON.stringify(body),
  });
}

function authorize(organizationId?: string, botId?: string) {
  auth.mockResolvedValue({
    user: { id: 'account-1' },
    organizationId,
    botId,
    authFailedResponse: null,
  } as Awaited<ReturnType<typeof getGatewayUserFromAuth>>);
}

beforeEach(() => {
  jest.clearAllMocks();
  authorize();
  resolveBearer.mockReturnValue({ kind: 'legacy' });
  floodLimit.mockResolvedValue(null);
  decide.mockResolvedValue(null);
  fetchPreview.mockResolvedValue(responseFixture);
  deniedForMember.mockResolvedValue([]);
  getUnavailable.mockResolvedValue(new Set());
  getAccount.mockResolvedValue({ balance: 10_000 });
  getTable.mockResolvedValue(null);
  resolveModel.mockImplementation(async id => id);
  getRedis.mockResolvedValue({ multi: () => ({ incr }) } as unknown as Awaited<
    ReturnType<typeof getDeferredRedisClient>
  >);
  exec.mockResolvedValue([1, 1]);
});

test('requires a bearer and stops on an org refusal before quota, routing or billing', async () => {
  expect((await handleAutoRoutingPreview(request(undefined, ''))).status).toBe(401);
  expect(primeBouncerDecide).not.toHaveBeenCalled();
  expect(auth).not.toHaveBeenCalled();
  auth.mockResolvedValue({
    user: null,
    authFailedResponse: NextResponse.json(
      { success: false, error: 'organization refused' },
      { status: 403 }
    ),
    authorizationRefused: true,
  });
  expect((await handleAutoRoutingPreview(request())).status).toBe(403);
  expect(getRedis).not.toHaveBeenCalled();
  expect(getAccount).not.toHaveBeenCalled();
  expect(fetchPreview).not.toHaveBeenCalled();
});

test('runs the existing flood limit with the resolved bearer before account or body lookup', async () => {
  const bearer = { kind: 'uts', subject: 'account-1' } as const;
  resolveBearer.mockReturnValue(bearer);
  floodLimit.mockResolvedValueOnce(NextResponse.json({ error: 'rate limit' }, { status: 429 }));
  const req = request({ invalid: true });

  expect((await handleAutoRoutingPreview(req)).status).toBe(429);
  expect(jest.mocked(primeBouncerDecide).mock.invocationCallOrder[0]).toBeLessThan(
    resolveBearer.mock.invocationCallOrder[0]
  );
  expect(decide).not.toHaveBeenCalled();
  expect(floodLimit).toHaveBeenCalledWith(req, undefined, bearer);
  expect(auth).not.toHaveBeenCalled();
  expect(getRedis).not.toHaveBeenCalled();
  expect(fetchPreview).not.toHaveBeenCalled();
});

test.each([
  ['restricted', 403],
  ['spend_limited', 429],
] as const)('applies the enforced %s Bouncer verdict before dispatch', async (code, status) => {
  decide.mockResolvedValueOnce({ enforced: true, code, flags: [], spendWatch: true });

  expect((await handleAutoRoutingPreview(request())).status).toBe(status);
  expect(fetchPreview).not.toHaveBeenCalled();
});

test('sends spend-watch context with the admitted classifier call', async () => {
  decide.mockResolvedValueOnce({ enforced: false, flags: [], spendWatch: true });

  expect((await handleAutoRoutingPreview(request())).status).toBe(200);
  expect(fetchPreview).toHaveBeenCalledWith(
    expect.objectContaining({
      bouncerSpendWatch: expect.objectContaining({
        requestId: expect.any(String),
        occurredAt: expect.any(String),
        accountId: 'user:account-1',
        apiKind: 'systemone',
      }),
    })
  );
});

test('forwards validated inbound trace context to the preview worker call', async () => {
  const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
  const tracestate = 'congo=t61rcWkgMzE';
  const req = new Request('https://gateway.test/api/v1/auto-routing/preview', {
    method: 'POST',
    headers: {
      authorization: 'Bearer fixture',
      'content-type': 'application/json',
      traceparent,
      tracestate,
    },
    body: JSON.stringify({ prompt: 'Write a test', profile: 'frontier' }),
  });

  expect((await handleAutoRoutingPreview(req)).status).toBe(200);
  expect(fetchPreview).toHaveBeenCalledWith(expect.anything(), {
    traceContext: { traceparent, tracestate, traceId: '4bf92f3577b34da6a3ce929d0e0e4736' },
  });
});

test('drops malformed trace context before calling the preview worker', async () => {
  const req = new Request('https://gateway.test/api/v1/auto-routing/preview', {
    method: 'POST',
    headers: {
      authorization: 'Bearer fixture',
      'content-type': 'application/json',
      traceparent: 'ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      tracestate: 'congo=t61rcWkgMzE',
    },
    body: JSON.stringify({ prompt: 'Write a test', profile: 'frontier' }),
  });

  expect((await handleAutoRoutingPreview(req)).status).toBe(200);
  expect(fetchPreview).toHaveBeenCalledWith(expect.anything());
});

test.each([
  { prompt: '   ', profile: 'frontier' },
  { prompt: 'draft' },
  { prompt: 'draft', profile: 'free' },
  { prompt: 'draft', profile: 'efficient', sessionId: 'session' },
])('refuses invalid draft input %o before quota or spend', async body => {
  expect((await handleAutoRoutingPreview(request(body))).status).toBe(400);
  expect(getRedis).not.toHaveBeenCalled();
  expect(decide).not.toHaveBeenCalled();
  expect(fetchPreview).not.toHaveBeenCalled();
});

test('starts the Bouncer decision while the routing table lookup is still pending', async () => {
  let tableStarted!: () => void;
  const started = new Promise<void>(resolve => {
    tableStarted = resolve;
  });
  let releaseTable!: () => void;
  const tableGate = new Promise<void>(resolve => {
    releaseTable = resolve;
  });
  getTable.mockImplementationOnce(async () => {
    tableStarted();
    await tableGate;
    return null;
  });

  const pending = handleAutoRoutingPreview(request());
  await started;
  expect(decide).toHaveBeenCalledTimes(1);
  releaseTable();
  expect((await pending).status).toBe(200);
});

test('observes a Bouncer decision failure without an unhandled rejection on an early table return', async () => {
  authorize(organizationId);
  const failure = new Error('bouncer_unavailable');
  let rejectDecide!: (error: Error) => void;
  decide.mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        rejectDecide = reject;
      })
  );
  const unhandledRejection = jest.fn();
  process.on('unhandledRejection', unhandledRejection);
  try {
    getTable.mockResolvedValueOnce(null);
    const response = await handleAutoRoutingPreview(request());
    rejectDecide(failure);
    await new Promise(resolve => setImmediate(resolve));
    expect(response.status).toBe(503);
    expect(unhandledRejection).not.toHaveBeenCalled();
    expect(fetchPreview).not.toHaveBeenCalled();
  } finally {
    process.off('unhandledRejection', unhandledRejection);
  }
});

test('uses the longer Redis write timeout and refuses the sixth preview before work', async () => {
  exec.mockResolvedValueOnce([5, 1]).mockResolvedValueOnce([6, 1]);
  expect((await handleAutoRoutingPreview(request())).status).toBe(200);
  const refused = await handleAutoRoutingPreview(request());
  expect(refused.status).toBe(429);
  expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
  expect(getRedis).toHaveBeenCalledTimes(2);
  expect(incr).toHaveBeenCalledWith(
    expect.stringMatching(/^auto-routing:preview:v1:account-1:\d+$/)
  );
  expect(expire).toHaveBeenCalledWith(expect.any(String), 60);
  expect(fetchPreview).toHaveBeenCalledTimes(1);
});

test.each([null, [1, 0], ['1', 1]])('fails closed for a malformed Redis result %o', async value => {
  exec.mockResolvedValue(value);
  expect((await handleAutoRoutingPreview(request())).status).toBe(503);
  expect(fetchPreview).not.toHaveBeenCalled();
});

test('fails closed when Redis is unreachable', async () => {
  exec.mockRejectedValueOnce(new Error('redis failed'));
  expect((await handleAutoRoutingPreview(request())).status).toBe(503);
  expect(fetchPreview).not.toHaveBeenCalled();
});

test('sends only the normalized draft and projects the public response', async () => {
  const response = await handleAutoRoutingPreview(request());
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(fetchPreview).toHaveBeenCalledWith(
    expect.objectContaining({
      router: 'frontier',
      userId: 'account-1',
      organizationId: null,
      input: expect.objectContaining({
        requestedModel: 'kilo-auto/frontier',
        userPromptPrefix: 'Write a test',
        messageCount: 1,
      }),
    })
  );
  const { comparisonContext: _context, ...publicPreview } = responseFixture;
  const body = await response.json();
  expect(AutoRoutingPreviewPublicResponseSchema.parse(body)).toEqual(body);
  expect(body).toEqual({
    ...publicPreview,
    comparisons: {
      status: 'available',
      tableVersion: 'bench-v1',
      tableGeneratedAt: '2026-12-01T00:00:00Z',
      candidates: [
        {
          model: 'fixture/prediction',
          variant: 'high',
          avgCostUsdPerBenchmarkCase: 0.02,
          taskFit: 'meets_threshold',
          benchmarkRuns: 30,
          predicted: true,
          current: false,
        },
        {
          model: 'fixture/alternative',
          variant: null,
          avgCostUsdPerBenchmarkCase: 0,
          taskFit: 'below_threshold',
          benchmarkRuns: null,
          predicted: false,
          current: false,
        },
      ],
    },
  });
  expect(fetchPreview).toHaveBeenCalledWith(
    expect.not.objectContaining({ currentModel: expect.anything() })
  );
});

test('returns worker benchmark numbers only for allowed pairs and a verified current model', async () => {
  authorize(organizationId);
  getTable.mockResolvedValue(policyTable);
  workerMeasuring({ model: 'fixture/current', variant: null });
  deniedForMember.mockImplementation(async ({ modelIds }) =>
    modelIds.filter(model => model === 'fixture/alternative')
  );
  resolveModel.mockImplementation(async id =>
    id === '~fixture/current-latest' ? 'fixture/current' : id
  );

  const response = await handleAutoRoutingPreview(
    request({
      prompt: 'Write a test',
      profile: 'frontier',
      currentModel: { model: '~Fixture/Current-Latest', variant: null },
    })
  );
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.comparisons).toEqual({
    status: 'available',
    tableVersion: 'bench-v1',
    tableGeneratedAt: '2026-12-01T00:00:00Z',
    candidates: [
      {
        model: 'fixture/prediction',
        variant: 'high',
        avgCostUsdPerBenchmarkCase: 0.02,
        taskFit: 'meets_threshold',
        benchmarkRuns: 30,
        predicted: true,
        current: false,
      },
      {
        model: 'fixture/current',
        variant: null,
        avgCostUsdPerBenchmarkCase: 0.04,
        taskFit: 'meets_threshold',
        benchmarkRuns: 12,
        predicted: false,
        current: true,
      },
    ],
  });
  expect(AutoRoutingPreviewComparisonsSchema.parse(body.comparisons)).toEqual(body.comparisons);
  expect(body).not.toHaveProperty('comparisonContext');
  expect(body.predictedVariant).toBe('high');
  expect(body).not.toHaveProperty('recommendation');
  expect(fetchPreview).toHaveBeenCalledWith(
    expect.objectContaining({ currentModel: { model: 'fixture/current', variant: null } })
  );
  expect(deniedForMember).toHaveBeenCalledWith({
    userId: 'account-1',
    organizationId,
    organizationBot: false,
    apiKind: 'chat_completions',
    modelIds: ['~fixture/current-latest', 'fixture/current'],
  });
  expect(resolveModel.mock.calls.filter(([id]) => id === '~fixture/current-latest')).toHaveLength(
    1
  );
});

test('requires an explicit current-model variant', async () => {
  const response = await handleAutoRoutingPreview(
    request({ prompt: 'Write a test', profile: 'frontier', currentModel: { model: 'a/b' } })
  );
  expect(response.status).toBe(400);
  expect(fetchPreview).not.toHaveBeenCalled();
});

test('keeps the preview when the current model is a virtual auto model', async () => {
  const response = await handleAutoRoutingPreview(
    request({
      prompt: 'Write a test',
      profile: 'frontier',
      currentModel: { model: 'kilo-auto/efficient', variant: null },
    })
  );
  expect(response.status).toBe(200);
  expect(fetchPreview).toHaveBeenCalledWith(
    expect.not.objectContaining({ currentModel: expect.anything() })
  );
});

test('does not send or mark a current model denied in the caller organization', async () => {
  authorize(organizationId);
  getTable.mockResolvedValue(policyTable);
  workerMeasuring({ model: 'fixture/current', variant: null });
  deniedForMember.mockImplementation(async ({ modelIds }) =>
    modelIds.filter(model => model === 'fixture/current')
  );
  resolveModel.mockImplementation(async id =>
    id === '~fixture/current-latest' ? 'fixture/current' : id
  );

  const response = await handleAutoRoutingPreview(
    request({
      prompt: 'Write a test',
      profile: 'frontier',
      currentModel: { model: '~fixture/current-latest', variant: null },
    })
  );
  const body = await response.json();
  expect(fetchPreview).toHaveBeenCalledWith(
    expect.not.objectContaining({ currentModel: expect.anything() })
  );
  expect(body.comparisons.candidates.map(({ model }: { model: string }) => model)).toEqual([
    'fixture/prediction',
    'fixture/alternative',
  ]);
  expect(body.comparisons.candidates[1]).toMatchObject({
    avgCostUsdPerBenchmarkCase: 0,
    current: false,
  });
});

test('reports no_comparison_context and keeps the prediction for a worker without context', async () => {
  const { comparisonContext: _context, ...legacy } = responseFixture;
  fetchPreview.mockResolvedValueOnce(legacy);
  const response = await handleAutoRoutingPreview(request());
  await expect(response.json()).resolves.toMatchObject({
    model: 'fixture/prediction',
    comparisons: { status: 'unavailable', reason: 'no_comparison_context' },
  });
});

test('reports no_benchmark_numbers for a worker context without numbers', async () => {
  const context = AutoRoutingPreviewResponseSchema.shape.comparisonContext.parse({
    tableVersion: 'bench-v1',
    eligibleCandidates: [{ model: 'fixture/prediction', variant: 'high' }],
  });
  fetchPreview.mockResolvedValueOnce({ ...responseFixture, comparisonContext: context });
  const response = await handleAutoRoutingPreview(request());
  await expect(response.json()).resolves.toEqual({
    model: 'fixture/prediction',
    predictedVariant: 'high',
    taskType: 'implementation',
    subtaskType: 'feature_development',
    classifierAttributes: responseFixture.classifierAttributes,
    comparisons: { status: 'unavailable', reason: 'no_benchmark_numbers' },
  });
});

test('uses the organization bot principal and policy for current-model comparisons', async () => {
  authorize(organizationId, 'organization-bot-key');
  getTable.mockResolvedValue(policyTable);
  workerMeasuring({ model: 'fixture/current', variant: null });

  const response = await handleAutoRoutingPreview(
    request({
      prompt: 'Write a test',
      profile: 'frontier',
      currentModel: { model: 'fixture/current', variant: null },
    })
  );
  expect(response.status).toBe(200);
  expect(fetchPreview).toHaveBeenCalledWith(
    expect.objectContaining({
      userId: `org-bot-key:${organizationId}`,
      organizationId,
    })
  );
  expect(getAccount).toHaveBeenCalledWith(
    organizationId,
    { id: 'account-1' },
    expect.anything(),
    undefined,
    true
  );
  expect(deniedForMember).toHaveBeenCalledWith({
    userId: `org-bot-key:${organizationId}`,
    organizationId,
    organizationBot: true,
    apiKind: 'chat_completions',
    modelIds: ['fixture/current'],
  });
  expect((await response.json()).comparisons.candidates).toContainEqual(
    expect.objectContaining({ model: 'fixture/current', current: true })
  );
});

test.each(['alias', 'policy'] as const)(
  'keeps the preview when current-model %s lookup fails',
  async failure => {
    authorize(organizationId);
    getTable.mockResolvedValue(policyTable);
    workerMeasuring({ model: 'fixture/current', variant: null });
    if (failure === 'alias') {
      resolveModel.mockImplementation(async id => {
        if (id === 'fixture/current') throw new Error('private details');
        return id;
      });
    } else {
      deniedForMember.mockImplementation(async ({ modelIds }) => {
        if (modelIds.includes('fixture/current')) throw new Error('private details');
        return [];
      });
    }
    const response = await handleAutoRoutingPreview(
      request({
        prompt: 'Write a test',
        profile: 'frontier',
        currentModel: { model: 'fixture/current', variant: null },
      })
    );
    expect(response.status).toBe(200);
    expect(fetchPreview).toHaveBeenCalledWith(
      expect.not.objectContaining({ currentModel: expect.anything() })
    );
    const body = await response.json();
    expect(body.model).toBe('fixture/prediction');
    expect(
      body.comparisons.candidates.every((candidate: { current: boolean }) => !candidate.current)
    ).toBe(true);
  }
);

test('rejects the classifier transport before worker or paid work when only OpenRouter is off', async () => {
  authorize(organizationId);
  getAccount.mockResolvedValue({
    balance: 10_000,
    plan: 'enterprise',
    settings: { disable_openrouter: true },
  });
  getTable.mockResolvedValue(policyTable);

  const response = await handleAutoRoutingPreview(request());

  expect(response.status).toBe(404);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(decide).not.toHaveBeenCalled();
  expect(getTable).not.toHaveBeenCalled();
  expect(fetchPreview).not.toHaveBeenCalled();
});

test('applies the org policy before selection and rechecks returned pairs for table drift', async () => {
  authorize(organizationId);
  getAccount.mockResolvedValue({ balance: 10_000, settings: { data_collection: 'deny' } });
  getTable.mockResolvedValue(policyTable);
  deniedForMember
    .mockResolvedValueOnce(['fixture/blocked'])
    .mockResolvedValueOnce(['fixture/prediction']);
  const allowedClassifiers = {
    'fixture/classifier': { model: 'fixture/classifier', only: ['fixture-host'] },
  };
  jest
    .mocked(evaluateClassifiers)
    .mockResolvedValueOnce({ allowed: allowedClassifiers, conclusive: true });
  const result = await prepareAutoRoutingPreview(request());

  expect(fetchPreview).toHaveBeenCalledWith(
    expect.objectContaining({
      organizationId,
      allowedClassifiers,
      classifierProvider: { data_collection: 'deny' },
      routingPolicy: { deniedModelIds: ['fixture/blocked'] },
    })
  );
  expect(deniedForMember).toHaveBeenNthCalledWith(2, {
    userId: 'account-1',
    organizationId,
    organizationBot: false,
    apiKind: 'chat_completions',
    modelIds: ['fixture/prediction'],
  });
  expect(result).toMatchObject({
    kind: 'ok',
    preview: { model: null, predictedVariant: null, taskType: 'implementation' },
    comparisons: {
      status: 'available',
      tableVersion: 'bench-v1',
      candidates: [{ model: 'fixture/alternative', variant: null, predicted: false }],
    },
  });
});

test('explains a classifier refusal instead of reporting an outage', async () => {
  authorize(organizationId);
  getTable.mockResolvedValue(policyTable);
  fetchPreview.mockResolvedValue('classifier_not_allowed');
  const response = await handleAutoRoutingPreview(request());

  expect(response.status).toBe(404);
  expect(response.headers.get('cache-control')).toBe('no-store');
  await expect(response.json()).resolves.toMatchObject({
    error: expect.stringContaining('do not allow the Auto classifier'),
    error_type: 'model_not_allowed',
  });
});

describe('with an inference region', () => {
  const regional = {
    region: 'eu' as const,
    models: { 'fixture/classifier': { model: 'fixture/classifier', only: ['fixture-host'] } },
  };

  beforeEach(() => {
    authorize(organizationId);
    getTable.mockResolvedValue(policyTable);
    getAccount.mockResolvedValue({
      balance: 10_000,
      plan: 'enterprise',
      settings: { data_region: 'eu' },
    });
    jest
      .mocked(evaluateClassifiers)
      .mockResolvedValueOnce({ allowed: {}, regional, conclusive: true });
  });

  test('previews with the regional classifiers', async () => {
    const response = await handleAutoRoutingPreview(request());

    expect(response.status).toBe(200);
    expect(evaluateClassifiers).toHaveBeenCalledWith(
      expect.objectContaining({ openRouterDisabled: true, dataRegion: 'eu' })
    );
    expect(fetchPreview).toHaveBeenCalledWith(
      expect.objectContaining({ allowedClassifiers: {}, regionalClassifiers: regional })
    );
  });

  test('explains the region when the worker cannot classify there', async () => {
    fetchPreview.mockResolvedValue('classifier_not_allowed');
    const response = await handleAutoRoutingPreview(request());

    expect(response.status).toBe(404);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining('inference region (European Union)'),
      message: expect.not.stringContaining('BYOK'),
    });
  });
});

test('reports an outage when the refusal may come from missing catalog data', async () => {
  authorize(organizationId);
  getTable.mockResolvedValue(policyTable);
  jest.mocked(evaluateClassifiers).mockResolvedValueOnce({ allowed: {}, conclusive: false });
  fetchPreview.mockResolvedValue('classifier_not_allowed');
  const response = await handleAutoRoutingPreview(request());

  expect(response.status).toBe(503);
  await expect(response.json()).resolves.toMatchObject({ error: 'preview_unavailable' });
});

test('reports an outage when the classifier policy cannot be evaluated', async () => {
  authorize(organizationId);
  getTable.mockResolvedValue(policyTable);
  jest.mocked(evaluateClassifiers).mockRejectedValueOnce(new Error('replica unavailable'));
  const response = await handleAutoRoutingPreview(request());

  expect(response.status).toBe(503);
  expect(fetchPreview).not.toHaveBeenCalled();
});

test('keeps an authorized prediction when only comparison policy fails', async () => {
  authorize(organizationId);
  getTable.mockResolvedValue(policyTable);
  deniedForMember.mockImplementation(async ({ modelIds }) => {
    if (modelIds.includes('fixture/alternative')) throw new Error('alternative policy unavailable');
    return [];
  });

  const response = await handleAutoRoutingPreview(request());

  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toMatchObject({
    model: 'fixture/prediction',
    comparisons: { status: 'unavailable', reason: 'policy_check_failed' },
  });
  expect(fetchPreview).toHaveBeenCalledTimes(1);
});

test('evaluates each model policy once per request and again for the next request', async () => {
  authorize(organizationId);
  getTable.mockResolvedValue(policyTable);
  const preview = () =>
    handleAutoRoutingPreview(
      request({
        prompt: 'Write a test',
        profile: 'frontier',
        currentModel: { model: 'fixture/alternative', variant: null },
      })
    );

  const body = await (await preview()).json();
  expect(body.comparisons.candidates).toContainEqual(
    expect.objectContaining({ model: 'fixture/alternative', current: true })
  );
  expect(deniedForMember.mock.calls.map(([{ modelIds }]) => modelIds).sort()).toEqual([
    ['fixture/alternative'],
    ['fixture/blocked'],
    ['fixture/prediction'],
  ]);
  expect(resolveModel.mock.calls.map(([id]) => id).sort()).toEqual([
    'fixture/alternative',
    'fixture/blocked',
    'fixture/prediction',
  ]);

  await preview();
  expect(deniedForMember).toHaveBeenCalledTimes(6);
});

test('retries a model policy check that failed earlier in the request', async () => {
  authorize(organizationId);
  getTable.mockResolvedValue(policyTable);
  deniedForMember.mockImplementation(async ({ modelIds }) => {
    if (modelIds.includes('fixture/alternative') && deniedForMember.mock.calls.length === 3) {
      throw new Error('comparison policy unavailable');
    }
    return modelIds.filter(model => model === 'fixture/alternative');
  });

  const result = await prepareAutoRoutingPreview(request());
  if (result.kind !== 'ok') throw new Error('expected a preview');
  expect(result.comparisons).toEqual({ status: 'unavailable', reason: 'policy_check_failed' });
  await expect(result.deniedModels(['fixture/alternative'])).resolves.toEqual(
    new Set(['fixture/alternative'])
  );
  expect(deniedForMember).toHaveBeenCalledTimes(4);
});

test('fails closed when the predicted model policy cannot be checked', async () => {
  authorize(organizationId);
  getTable.mockResolvedValue(policyTable);
  deniedForMember
    .mockResolvedValueOnce([])
    .mockRejectedValueOnce(new Error('prediction policy unavailable'));

  expect((await handleAutoRoutingPreview(request())).status).toBe(503);
  expect(deniedForMember).toHaveBeenCalledTimes(2);
});

test('keeps classification without a pick and returns unavailable for a missing worker route', async () => {
  fetchPreview
    .mockResolvedValueOnce({ ...responseFixture, model: null, predictedVariant: null })
    .mockResolvedValueOnce(null);
  await expect((await handleAutoRoutingPreview(request())).json()).resolves.toMatchObject({
    model: null,
    predictedVariant: null,
    taskType: 'implementation',
  });
  expect((await handleAutoRoutingPreview(request())).status).toBe(503);
});

test('excludes operator-configured unavailable models from personal previews', async () => {
  getUnavailable.mockResolvedValue(new Set(['fixture/prediction']));
  deniedForMember.mockResolvedValue(['fixture/prediction']);

  const result = await prepareAutoRoutingPreview(request());

  expect(fetchPreview).toHaveBeenCalledWith(
    expect.objectContaining({
      routingPolicy: { deniedModelIds: ['fixture/prediction'] },
    })
  );
  expect(result).toMatchObject({
    kind: 'ok',
    preview: { model: null, predictedVariant: null, taskType: 'implementation' },
    comparisons: {
      status: 'available',
      candidates: [{ model: 'fixture/alternative', variant: null, predicted: false }],
    },
  });
});

test('filters a personal preview table and retries failed eligibility checks', async () => {
  getTable.mockResolvedValue(policyTable);
  deniedForMember.mockImplementation(async ({ modelIds }) =>
    modelIds.filter(id => ['fixture/blocked', 'fixture/current'].includes(id))
  );

  const result = await prepareAutoRoutingPreview(request());
  if (result.kind !== 'ok') throw new Error('expected a preview');
  expect(deniedForMember).toHaveBeenCalledWith(
    expect.objectContaining({ organizationId: null, modelIds: ['fixture/blocked'] })
  );
  expect(fetchPreview).toHaveBeenCalledWith(
    expect.objectContaining({ routingPolicy: { deniedModelIds: ['fixture/blocked'] } })
  );
  const calls = deniedForMember.mock.calls.length;

  await expect(result.deniedModels(['fixture/prediction'])).resolves.toEqual(new Set());
  expect(deniedForMember).toHaveBeenCalledTimes(calls);
  await expect(result.deniedModels(['fixture/current', 'fixture/prediction'])).resolves.toEqual(
    new Set(['fixture/current'])
  );
  await expect(result.deniedModels(['fixture/current'])).resolves.toEqual(
    new Set(['fixture/current'])
  );
  expect(deniedForMember).toHaveBeenCalledTimes(calls + 1);

  deniedForMember.mockRejectedValueOnce(new Error('unavailable list down'));
  await expect(result.deniedModels(['fixture/other'])).rejects.toThrow('unavailable list down');
  await expect(result.deniedModels(['fixture/other'])).resolves.toEqual(new Set());
  expect(deniedForMember).toHaveBeenCalledTimes(calls + 3);
});

test('passes chat_completions apiKind to org policy checks during preview', async () => {
  authorize(organizationId);
  getTable.mockResolvedValue(policyTable);

  await prepareAutoRoutingPreview(request());

  expect(deniedForMember).toHaveBeenCalledWith(
    expect.objectContaining({
      organizationId,
      apiKind: 'chat_completions',
    })
  );
});
