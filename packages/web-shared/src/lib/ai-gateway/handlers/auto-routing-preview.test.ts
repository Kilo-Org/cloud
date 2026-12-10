import { NextResponse } from 'next/server';
import { getGatewayUserFromAuth, resolveGatewayBearer } from './gateway-bearer';
import { handleAutoRoutingPreview, prepareAutoRoutingPreview } from './auto-routing-preview';
import { getDeferredRedisClient } from '@kilocode/web-shared/lib/redis';
import { fetchAutoRoutingPreview } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-decision';
import { deniedAutoRoutingModelIdsForMember } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-denied-models';
import { getConfiguredUnavailableModelIdSet } from '@kilocode/web-shared/lib/ai-gateway/unavailable-models';
import { getCachedRoutingTable } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-table-cache';
import { getBalanceAndOrgSettings } from '@kilocode/web-shared/lib/organizations/organization-usage';
import type { AutoRoutingPreviewResponse } from '@kilocode/auto-routing-contracts';
import { DEFAULT_ORGANIZATION_FEATURES } from '@kilocode/web-shared/lib/ai-gateway/gateway-config';
import { getRuntimeOrganizationFeatures } from '@kilocode/web-shared/lib/ai-gateway/organization-features';
import { gatewayAccountRateLimitRejection } from '@kilocode/web-shared/lib/ai-gateway/gateway-admission';
import { startBouncerDecide } from '@kilocode/web-shared/lib/bouncer/inference';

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
jest.mock('@kilocode/web-shared/lib/ai-gateway/organization-features', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/ai-gateway/organization-features'),
  getRuntimeOrganizationFeatures: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-routing-decision', () => ({
  fetchAutoRoutingPreview: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-routing-table-cache', () => ({
  getCachedRoutingTable: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-routing-denied-models', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/ai-gateway/auto-routing-denied-models'),
  deniedAutoRoutingModelIdsForMember: jest.fn(),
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
const orgFeatures = jest.mocked(getRuntimeOrganizationFeatures);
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
    eligibleCandidates: [
      { model: 'fixture/prediction', variant: 'high' },
      { model: 'fixture/alternative', variant: null },
    ],
  },
} satisfies AutoRoutingPreviewResponse;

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

function authorize(organizationId?: string) {
  auth.mockResolvedValue({
    user: { id: 'account-1' },
    organizationId,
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
  orgFeatures.mockResolvedValue(DEFAULT_ORGANIZATION_FEATURES);
  getTable.mockResolvedValue(null);
  getRedis.mockResolvedValue({ multi: () => ({ incr }) } as unknown as Awaited<
    ReturnType<typeof getDeferredRedisClient>
  >);
  exec.mockResolvedValue([1, 1]);
});

test('requires a bearer and stops on an org refusal before quota, routing or billing', async () => {
  expect((await handleAutoRoutingPreview(request(undefined, ''))).status).toBe(401);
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

test.each([
  { prompt: '   ', profile: 'frontier' },
  { prompt: 'draft' },
  { prompt: 'draft', profile: 'free' },
  { prompt: 'draft', profile: 'efficient', sessionId: 'session' },
])('refuses invalid draft input %o before quota or spend', async body => {
  expect((await handleAutoRoutingPreview(request(body))).status).toBe(400);
  expect(getRedis).not.toHaveBeenCalled();
  expect(fetchPreview).not.toHaveBeenCalled();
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
  const {
    predictedVariant: _variant,
    comparisonContext: _context,
    ...publicPreview
  } = responseFixture;
  await expect(response.json()).resolves.toEqual(publicPreview);
});

test.each([{ disable_openrouter: true }, { data_region: 'eu' }] as const)(
  'rejects the classifier transport under org settings %o before worker or paid work',
  async settings => {
    authorize(organizationId);
    orgFeatures.mockResolvedValue({
      ...DEFAULT_ORGANIZATION_FEATURES,
      gateway_settings: [organizationId],
    });
    getAccount.mockResolvedValue({ balance: 10_000, plan: 'enterprise', settings });
    getTable.mockResolvedValue(policyTable);

    const response = await handleAutoRoutingPreview(request());

    expect(response.status).toBe(404);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(getTable).not.toHaveBeenCalled();
    expect(fetchPreview).not.toHaveBeenCalled();
  }
);

test('applies the org policy before selection and rechecks returned pairs for table drift', async () => {
  authorize(organizationId);
  getAccount.mockResolvedValue({ balance: 10_000, settings: { data_collection: 'deny' } });
  getTable.mockResolvedValue(policyTable);
  deniedForMember
    .mockResolvedValueOnce(['fixture/blocked'])
    .mockResolvedValueOnce(['fixture/prediction']);
  const result = await prepareAutoRoutingPreview(request());

  expect(fetchPreview).toHaveBeenCalledWith(
    expect.objectContaining({
      organizationId,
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
    preview: { model: null, taskType: 'implementation' },
    predictedModel: null,
    comparisonContext: {
      tableVersion: 'bench-v1',
      eligibleCandidates: [{ model: 'fixture/alternative', variant: null }],
    },
  });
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
  await expect(response.json()).resolves.toMatchObject({ model: 'fixture/prediction' });
  expect(fetchPreview).toHaveBeenCalledTimes(1);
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
    taskType: 'implementation',
  });
  expect((await handleAutoRoutingPreview(request())).status).toBe(503);
});

test('excludes operator-configured unavailable models from personal previews', async () => {
  getUnavailable.mockResolvedValue(new Set(['fixture/prediction']));

  const result = await prepareAutoRoutingPreview(request());

  expect(fetchPreview).toHaveBeenCalledWith(
    expect.objectContaining({
      routingPolicy: { deniedModelIds: ['fixture/prediction'] },
    })
  );
  expect(result).toMatchObject({
    kind: 'ok',
    preview: { model: null, taskType: 'implementation' },
    predictedModel: null,
    comparisonContext: {
      eligibleCandidates: [{ model: 'fixture/alternative', variant: null }],
    },
  });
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
