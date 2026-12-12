import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type * as AnonymousModule from '@kilocode/web-shared/lib/anonymous';
import type * as ByokModule from '@kilocode/web-shared/lib/ai-gateway/byok';
import type * as AutoFreeConfigModule from '@kilocode/web-shared/lib/ai-gateway/auto-model/auto-free-config';
import type * as AutoFreeStickinessModule from '@kilocode/web-shared/lib/ai-gateway/auto-model/auto-free-stickiness';
import type * as GatewayModelsCache from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import type * as DirectByokModule from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import type * as UnavailableModelsModule from '@kilocode/web-shared/lib/ai-gateway/unavailable-models';
import type * as ModelResolutionModule from './llm-proxy-model-resolution';

jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-model/auto-free-config', () => ({
  ...jest.requireActual<typeof AutoFreeConfigModule>(
    '@kilocode/web-shared/lib/ai-gateway/auto-model/auto-free-config'
  ),
  getConfiguredAutoFreeModels: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache', () => ({
  ...jest.requireActual<typeof GatewayModelsCache>(
    '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache'
  ),
  getOpenRouterChatModelIdsFromDatabase: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-model/auto-free-stickiness', () => ({
  ...jest.requireActual<typeof AutoFreeStickinessModule>(
    '@kilocode/web-shared/lib/ai-gateway/auto-model/auto-free-stickiness'
  ),
  readAutoFreeStickyModel: jest.fn(async () => null),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/direct-byok', () => ({
  ...jest.requireActual<typeof DirectByokModule>(
    '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok'
  ),
  getDirectByokModel: jest.fn(async () => null),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/unavailable-models', () => ({
  ...jest.requireActual<typeof UnavailableModelsModule>(
    '@kilocode/web-shared/lib/ai-gateway/unavailable-models'
  ),
  getConfiguredUnavailableModelIdSet: jest.fn(async () => new Set<string>()),
  isConfiguredUnavailableModel: jest.fn(async () => false),
}));

const { resolveModel } = jest.requireActual<typeof ModelResolutionModule>(
  './llm-proxy-model-resolution'
);
const { createAnonymousContext } = jest.requireActual<typeof AnonymousModule>(
  '@kilocode/web-shared/lib/anonymous'
);
const { NO_STORED_BYOK_KEYS } = jest.requireActual<typeof ByokModule>(
  '@kilocode/web-shared/lib/ai-gateway/byok'
);
const { getConfiguredAutoFreeModels } = jest.requireMock<jest.Mocked<typeof AutoFreeConfigModule>>(
  '@kilocode/web-shared/lib/ai-gateway/auto-model/auto-free-config'
);
const { getOpenRouterChatModelIdsFromDatabase } = jest.requireMock<
  jest.Mocked<typeof GatewayModelsCache>
>('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache');

const FREE_MODELS = ['nvidia/nemotron-3-ultra-550b-a55b:free', 'poolside/laguna-s-2.1:free'];

function headers() {
  return {
    mode: null,
    taskId: 'task-1',
    sessionId: 'header-session',
    parentSessionId: null,
    clientRequestId: null,
    machineId: null,
    userAgent: null,
    vercelRequestId: 'vercel-request-1',
  };
}

function context(model: string) {
  const request = {
    kind: 'chat_completions' as const,
    body: { model, messages: [] },
  };
  return {
    request,
    requestBodyText: JSON.stringify(request.body),
    autoDecisionToken: null,
    ipAddress: '203.0.113.1',
    headers: headers(),
    providerHints: { provider: null, providerOptions: null },
    effectivePrivacy: {},
    callerPromise: Promise.resolve({
      kind: 'anonymous' as const,
      user: createAnonymousContext('203.0.113.1'),
    }),
    balanceAndSettingsPromise: Promise.resolve({
      balance: 0,
      settings: undefined,
      plan: undefined,
    }),
    organizationGroupPolicyPromise: Promise.resolve(null),
    loadStoredByokKeys: async () => NO_STORED_BYOK_KEYS,
    feature: 'code-review',
  };
}

function resolutionLines(log: jest.SpiedFunction<typeof console.log>): Record<string, unknown>[] {
  return log.mock.calls
    .map(([line]) => (typeof line === 'string' ? line : null))
    .filter((line): line is string => line?.startsWith('{"event":"auto_free_resolution"') ?? false)
    .map(line => JSON.parse(line) as Record<string, unknown>);
}

describe('resolveModel kilo-auto/free telemetry', () => {
  let consoleLog: jest.SpiedFunction<typeof console.log>;

  beforeEach(() => {
    consoleLog = jest.spyOn(console, 'log').mockImplementation(() => {});
    getConfiguredAutoFreeModels.mockResolvedValue(
      FREE_MODELS.map(model => ({ model, weight: 1, reasoning: { enabled: true } }))
    );
    getOpenRouterChatModelIdsFromDatabase.mockResolvedValue(new Set(FREE_MODELS));
  });

  afterEach(() => {
    consoleLog.mockRestore();
  });

  it('emits the resolution with the request header correlation', async () => {
    const result = await resolveModel(context('kilo-auto/free'));

    expect(result).toMatchObject({ kind: 'routed', autoModel: 'kilo-auto/free' });
    const lines = resolutionLines(consoleLog);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      event: 'auto_free_resolution',
      requested_model: 'kilo-auto/free',
      pick_source: 'weighted',
      eligible_count: 2,
      session_id: 'header-session',
      vercel_request_id: 'vercel-request-1',
      feature: 'code-review',
      api_kind: 'chat_completions',
    });
    expect(FREE_MODELS).toContain(lines[0]?.resolved_model);
  });

  it('emits nothing for a direct model request', async () => {
    await resolveModel(context('anthropic/claude-haiku-4'));

    expect(resolutionLines(consoleLog)).toHaveLength(0);
  });
});
