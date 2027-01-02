import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type * as GatewayModelsCache from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import type { GatewayModelMap } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import type * as AutoFreeConfigModule from '@kilocode/web-shared/lib/ai-gateway/auto-model/auto-free-config';
import type * as AutoFreeStickinessModule from '@kilocode/web-shared/lib/ai-gateway/auto-model/auto-free-stickiness';
import type * as FreeModelUpstreamErrorCacheModule from '@kilocode/web-shared/lib/ai-gateway/providers/free-model-upstream-error-cache';
import type { FreeModelGateway } from '@kilocode/web-shared/lib/ai-gateway/providers/free-model-upstream-error-cache';

const claudeReasoning: GatewayModelMap[string]['reasoning'] = {
  mandatory: false,
  supported_efforts: ['max', 'xhigh', 'high', 'medium', 'low'],
};

const openRouterModels: GatewayModelMap = {
  'anthropic/claude-haiku-4.5': {
    id: 'anthropic/claude-haiku-4.5',
    name: 'Claude Haiku 4.5',
    endpoints: [],
    reasoning: claudeReasoning,
  },
  'anthropic/claude-sonnet-5': {
    id: 'anthropic/claude-sonnet-5',
    name: 'Claude Sonnet 5',
    endpoints: [],
    reasoning: claudeReasoning,
  },
  'mistralai/mistral-medium-3-5': {
    id: 'mistralai/mistral-medium-3-5',
    name: 'Mistral Medium 3.5',
    endpoints: [],
    reasoning: { mandatory: false },
  },
};

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache', () => ({
  ...jest.requireActual<typeof GatewayModelsCache>(
    '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache'
  ),
  getOpenRouterModelsMetadataFromDatabase: async () => openRouterModels,
  getOpenRouterChatModelIdsFromDatabase: jest.fn(),
  resolveOpenRouterModelAlias: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-model/auto-free-config', () => ({
  ...jest.requireActual<typeof AutoFreeConfigModule>(
    '@kilocode/web-shared/lib/ai-gateway/auto-model/auto-free-config'
  ),
  getConfiguredAutoFreeModels: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-model/auto-free-stickiness', () => ({
  ...jest.requireActual<typeof AutoFreeStickinessModule>(
    '@kilocode/web-shared/lib/ai-gateway/auto-model/auto-free-stickiness'
  ),
  readAutoFreeStickyModel: jest.fn(async () => null),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/free-model-upstream-error-cache', () => ({
  ...jest.requireActual<typeof FreeModelUpstreamErrorCacheModule>(
    '@kilocode/web-shared/lib/ai-gateway/providers/free-model-upstream-error-cache'
  ),
  getFreeModelCooldownGateways: jest.fn(async () => new Map()),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/vercel', () => ({
  isVercelModel: jest.fn(async (model: string) => model === 'dual/model:free'),
  isVercelRoutingEnabledForModel: jest.fn(async () => true),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-routers', () => ({
  findCustomRouter: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/openrouter', () => ({
  getEnhancedOpenRouterModels: jest.fn(),
}));

jest.mock(
  '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server',
  () => ({
    getProviderSlugsForModel: jest.fn(async () => new Set(['moonshotai'])),
  })
);

import type * as AutoModelResolution from './resolution';
import {
  AUTO_SMALL_TARGET_MODELS,
  KILO_AUTO_BALANCED_MODEL,
  KILO_AUTO_EFFICIENT_MODEL,
  KILO_AUTO_FREE_MODEL,
  KILO_AUTO_FRONTIER_MODEL,
  KILO_AUTO_SMALL_MODEL,
  ORG_AUTO_MODEL,
} from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import type {
  AutoRoutingDecision,
  CustomRouterDefinition,
  CustomRouterReference,
} from '@kilocode/auto-routing-contracts';
import type { CustomRouterResolution } from './custom-router';
import type * as CustomRouters from '@kilocode/web-shared/lib/ai-gateway/custom-routers';
import { readDb } from '@kilocode/web-shared/lib/drizzle';

const { resolveAutoModel, applyResolvedAutoModel, applyResolvedModel } =
  jest.requireActual<typeof AutoModelResolution>('./resolution');

const baseParams = {
  model: KILO_AUTO_EFFICIENT_MODEL.id,
  modeHeader: null,
  sessionId: null,
  isAutoFreeCandidateAllowed: null,
};

const zeroBalancePromise = Promise.resolve(0);
const efficientFallback = { model: 'deepseek/deepseek-v4.1-flash-1214' };
const frontierFallback = { model: 'openai/gpt-6.1-terra' };
const {
  getOpenRouterChatModelIdsFromDatabase: mockedGetOpenRouterChatModelIds,
  resolveOpenRouterModelAlias,
} = jest.requireMock<jest.Mocked<typeof GatewayModelsCache>>(
  '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache'
);

beforeEach(() => {
  resolveOpenRouterModelAlias.mockImplementation(async id => {
    if (id === '~deepseek/deepseek-flash-latest') return efficientFallback.model;
    if (id === '~openai/gpt-terra-latest') return frontierFallback.model;
    return id;
  });
});
const { getConfiguredAutoFreeModels: mockedGetConfiguredAutoFreeModels } = jest.requireMock<
  jest.Mocked<typeof AutoFreeConfigModule>
>('@kilocode/web-shared/lib/ai-gateway/auto-model/auto-free-config');
const { autoFreeStickyKey, readAutoFreeStickyModel: mockedReadAutoFreeStickyModel } =
  jest.requireMock<jest.Mocked<typeof AutoFreeStickinessModule>>(
    '@kilocode/web-shared/lib/ai-gateway/auto-model/auto-free-stickiness'
  );
const { findCustomRouter: mockedFindCustomRouter } = jest.requireMock<
  jest.Mocked<typeof CustomRouters>
>('@kilocode/web-shared/lib/ai-gateway/custom-routers');
const { getFreeModelCooldownGateways: mockedGetFreeModelCooldownGateways } = jest.requireMock<
  jest.Mocked<typeof FreeModelUpstreamErrorCacheModule>
>('@kilocode/web-shared/lib/ai-gateway/providers/free-model-upstream-error-cache');

const sampleDecision: AutoRoutingDecision = {
  model: 'anthropic/claude-haiku-4',
  taskType: 'implementation',
  subtaskType: 'feature_development',
  source: 'benchmark',
  tableVersion: 'v1',
  sticky: false,
};

describe('resolveAutoModel Auto Small', () => {
  const gemma = 'google/gemma-4-26b-a4b-it';
  const luna = 'openai/gpt-6-luna';
  const haiku = 'anthropic/claude-haiku-5.5';

  beforeEach(() => {
    resolveOpenRouterModelAlias.mockImplementation(async id => {
      if (id === '~openai/gpt-luna-latest') return luna;
      if (id === '~anthropic/claude-haiku-latest') return haiku;
      return id;
    });
  });

  function resolveSmall(params: Partial<Parameters<typeof resolveAutoModel>[0]> = {}, balance = 1) {
    return resolveAutoModel(
      {
        ...baseParams,
        model: KILO_AUTO_SMALL_MODEL.id,
        apiKind: 'chat_completions',
        ...params,
      },
      Promise.resolve(balance)
    );
  }

  it.each([
    { balance: 1, target: gemma },
    { balance: 0, target: AUTO_SMALL_TARGET_MODELS.free },
    { balance: -1, target: AUTO_SMALL_TARGET_MODELS.free },
  ])('routes balance $balance to $target', async ({ balance, target }) => {
    expect(await resolveSmall({}, balance)).toEqual({ kind: 'ok', resolved: { model: target } });
  });

  it.each([
    { admitted: [gemma, luna, haiku], probed: [gemma], target: gemma },
    { admitted: [luna, haiku], probed: [gemma, luna], target: luna },
    { admitted: [haiku], probed: [gemma, luna, haiku], target: haiku },
    // Admission then refuses the preferred model with the specific reason.
    { admitted: [], probed: [gemma, luna, haiku], target: gemma },
  ])('probes the list in order and picks $target of $admitted', async row => {
    const isSmallCandidateAllowed = jest.fn(async (id: string) =>
      (row.admitted as string[]).includes(id)
    );

    expect(await resolveSmall({ isSmallCandidateAllowed })).toEqual({
      kind: 'ok',
      resolved: { model: row.target },
    });
    expect(isSmallCandidateAllowed.mock.calls.map(([id]) => id)).toEqual(row.probed);
  });
});

describe('resolveAutoModel — kilo-auto/efficient branch', () => {
  it('uses the caller’s fallback resolver when /decide times out', async () => {
    const resolveFallback = jest.fn(async (_tier: string) => 'openai/gpt-6-luna');
    const result = await resolveAutoModel(
      {
        ...baseParams,
        apiKind: 'chat_completions',
        efficientDecision: async () => null,
        resolveFallback,
      },
      zeroBalancePromise
    );

    expect(result).toEqual({
      kind: 'ok',
      resolved: { model: 'openai/gpt-6-luna' },
      routingOutcome: 'fallback',
    });
    expect(resolveFallback).toHaveBeenCalledWith('efficient');
  });

  it('returns auto_routing_unavailable when every fallback candidate is denied', async () => {
    const result = await resolveAutoModel(
      {
        ...baseParams,
        apiKind: 'chat_completions',
        efficientDecision: async () => null,
        resolveFallback: async () => null,
      },
      zeroBalancePromise
    );

    expect(result).toEqual({ kind: 'auto_routing_unavailable' });
  });

  it('resolves kilo-auto/balanced as an alias of kilo-auto/efficient', async () => {
    const result = await resolveAutoModel(
      {
        ...baseParams,
        model: KILO_AUTO_BALANCED_MODEL.id,
        apiKind: 'chat_completions',
        efficientDecision: async () => sampleDecision,
      },
      zeroBalancePromise
    );

    expect(result).toEqual({
      kind: 'ok',
      resolved: { model: sampleDecision.model },
      routingOutcome: 'auto',
    });
  });

  it('resolves to decision.model when the thunk returns a decision', async () => {
    const result = await resolveAutoModel(
      {
        ...baseParams,
        apiKind: 'chat_completions',
        efficientDecision: async () => sampleDecision,
      },
      zeroBalancePromise
    );

    expect(result).toEqual({
      kind: 'ok',
      resolved: { model: 'anthropic/claude-haiku-4' },
      routingOutcome: 'auto',
    });
  });

  it.each([
    ['efficient', KILO_AUTO_EFFICIENT_MODEL.id],
    ['frontier', KILO_AUTO_FRONTIER_MODEL.id],
  ])('never forwards the %s routing record to the upstream request', async (_, model) => {
    const decision: AutoRoutingDecision = {
      ...sampleDecision,
      routing: {
        labelSource: 'cached',
        switched: false,
        mode: {
          configured: 'cost_per_accuracy',
          source: 'default',
          effective: 'cost_per_accuracy',
          override: null,
        },
        freshPick: { model: sampleDecision.model, variant: null },
        candidates: [
          {
            model: sampleDecision.model,
            variant: null,
            accuracy: 0.9,
            avgCostUsd: 0.002,
            estimatedRequestCostUsd: null,
          },
        ],
        candidateCount: 1,
      },
    };
    const result = await resolveAutoModel(
      {
        ...baseParams,
        model,
        apiKind: 'chat_completions',
        efficientDecision: async () => decision,
        frontierDecision: async () => decision,
      },
      zeroBalancePromise
    );
    expect(result).toEqual({
      kind: 'ok',
      resolved: { model: sampleDecision.model },
      routingOutcome: 'auto',
    });
    const request = {
      kind: 'chat_completions',
      body: { model, messages: [{ role: 'user', content: 'hi' }] },
    } as unknown as Parameters<typeof applyResolvedModel>[0];
    if (result.kind === 'ok') applyResolvedModel(request, result.resolved);
    expect(JSON.stringify(request)).not.toContain('labelSource');
    expect(JSON.stringify(request)).not.toContain('candidateCount');
    expect(request.body).not.toHaveProperty('routing');
  });

  it('applies the decision reasoningEffort as a reasoning config', async () => {
    const result = await resolveAutoModel(
      {
        ...baseParams,
        apiKind: 'chat_completions',
        efficientDecision: async () => ({ ...sampleDecision, reasoningEffort: 'minimal' }),
      },
      zeroBalancePromise
    );

    expect(result).toEqual({
      kind: 'ok',
      routingOutcome: 'auto',
      resolved: {
        model: 'anthropic/claude-haiku-4',
        reasoning: { enabled: true, effort: 'minimal' },
      },
    });
  });

  it('omits reasoning when the decision reasoningEffort is null', async () => {
    const result = await resolveAutoModel(
      {
        ...baseParams,
        apiKind: 'chat_completions',
        efficientDecision: async () => ({ ...sampleDecision, reasoningEffort: null }),
      },
      zeroBalancePromise
    );

    expect(result).toEqual({
      kind: 'ok',
      resolved: { model: 'anthropic/claude-haiku-4' },
      routingOutcome: 'auto',
    });
  });

  it('uses the Efficient fallback when no thunk is provided and apiKind=responses', async () => {
    const result = await resolveAutoModel(
      { ...baseParams, apiKind: 'responses' },
      zeroBalancePromise
    );

    expect(result).toEqual({
      kind: 'ok',
      resolved: efficientFallback,
      routingOutcome: 'fallback',
    });
  });

  it('uses the Efficient fallback when no thunk is provided and apiKind=messages', async () => {
    const result = await resolveAutoModel(
      { ...baseParams, apiKind: 'messages' },
      zeroBalancePromise
    );

    expect(result).toEqual({
      kind: 'ok',
      resolved: efficientFallback,
      routingOutcome: 'fallback',
    });
  });

  it('uses the Efficient fallback when no thunk is provided and apiKind=chat_completions', async () => {
    const result = await resolveAutoModel(
      { ...baseParams, apiKind: 'chat_completions' },
      zeroBalancePromise
    );

    expect(result).toEqual({
      kind: 'ok',
      resolved: efficientFallback,
      routingOutcome: 'fallback',
    });
  });

  it.each([KILO_AUTO_BALANCED_MODEL.id, KILO_AUTO_EFFICIENT_MODEL.id])(
    'uses the Efficient fallback for %s when the worker returns no decision',
    async model => {
      const result = await resolveAutoModel(
        {
          ...baseParams,
          model,
          apiKind: 'chat_completions',
          efficientDecision: async () => null,
        },
        zeroBalancePromise
      );

      expect(result).toEqual({
        kind: 'ok',
        resolved: efficientFallback,
        routingOutcome: 'fallback',
      });
    }
  );

  it('uses the Efficient fallback when the worker returns a virtual auto model', async () => {
    const result = await resolveAutoModel(
      {
        ...baseParams,
        apiKind: 'chat_completions',
        efficientDecision: async () => ({
          ...sampleDecision,
          model: KILO_AUTO_EFFICIENT_MODEL.id,
        }),
      },
      zeroBalancePromise
    );

    expect(result).toEqual({
      kind: 'ok',
      resolved: efficientFallback,
      routingOutcome: 'fallback',
    });
  });

  it('does not call the thunk more than once', async () => {
    const thunk = jest.fn(async () => sampleDecision);

    await resolveAutoModel(
      {
        ...baseParams,
        apiKind: 'chat_completions',
        efficientDecision: thunk,
      },
      zeroBalancePromise
    );

    expect(thunk).toHaveBeenCalledTimes(1);
  });

  it('applies complete catalog settings for variant xhigh (distinct from max)', async () => {
    // Claude catalog: xhigh → effort xhigh + verbosity xhigh; max → effort max + verbosity max
    const claudeModel = 'anthropic/claude-sonnet-5';
    const xhighResult = await resolveAutoModel(
      {
        ...baseParams,
        apiKind: 'chat_completions',
        efficientDecision: async () => ({
          ...sampleDecision,
          model: claudeModel,
          variant: 'xhigh',
        }),
      },
      zeroBalancePromise
    );
    const maxResult = await resolveAutoModel(
      {
        ...baseParams,
        apiKind: 'chat_completions',
        efficientDecision: async () => ({
          ...sampleDecision,
          model: claudeModel,
          variant: 'max',
        }),
      },
      zeroBalancePromise
    );

    expect(xhighResult).toEqual({
      kind: 'ok',
      routingOutcome: 'auto',
      resolved: {
        model: claudeModel,
        reasoning: { enabled: true, effort: 'xhigh' },
        verbosity: 'xhigh',
      },
    });
    expect(maxResult).toEqual({
      kind: 'ok',
      routingOutcome: 'auto',
      resolved: {
        model: claudeModel,
        reasoning: { enabled: true, effort: 'max' },
        verbosity: 'max',
      },
    });
    expect(xhighResult).not.toEqual(maxResult);
  });

  it('applies Claude max variant with both reasoning and verbosity', async () => {
    const claudeModel = 'anthropic/claude-haiku-4.5';
    const result = await resolveAutoModel(
      {
        ...baseParams,
        apiKind: 'chat_completions',
        efficientDecision: async () => ({
          ...sampleDecision,
          model: claudeModel,
          variant: 'max',
        }),
      },
      zeroBalancePromise
    );

    expect(result).toEqual({
      kind: 'ok',
      routingOutcome: 'auto',
      resolved: {
        model: claudeModel,
        reasoning: { enabled: true, effort: 'max' },
        verbosity: 'max',
      },
    });
  });

  it('uses the Efficient fallback when variant is absent from the model catalog', async () => {
    // Claude has no "thinking" key — only none/low/medium/high/xhigh/max
    const result = await resolveAutoModel(
      {
        ...baseParams,
        apiKind: 'chat_completions',
        efficientDecision: async () => ({
          ...sampleDecision,
          model: 'anthropic/claude-sonnet-5',
          variant: 'thinking',
        }),
      },
      zeroBalancePromise
    );

    expect(result).toEqual({
      kind: 'ok',
      resolved: efficientFallback,
      routingOutcome: 'fallback',
    });
  });

  it('uses the Efficient fallback when the model exposes no variants but decision has a variant', async () => {
    const result = await resolveAutoModel(
      {
        ...baseParams,
        apiKind: 'chat_completions',
        efficientDecision: async () => ({
          ...sampleDecision,
          model: 'some-provider/unknown-model-without-variants',
          variant: 'high',
        }),
      },
      zeroBalancePromise
    );

    expect(result).toEqual({
      kind: 'ok',
      resolved: efficientFallback,
      routingOutcome: 'fallback',
    });
  });

  it('applies exact thinking and instant variant settings', async () => {
    // Optional reasoning without effort levels: instant + thinking
    const binaryModel = 'mistralai/mistral-medium-3-5';
    const thinkingResult = await resolveAutoModel(
      {
        ...baseParams,
        apiKind: 'chat_completions',
        efficientDecision: async () => ({
          ...sampleDecision,
          model: binaryModel,
          variant: 'thinking',
        }),
      },
      zeroBalancePromise
    );
    const instantResult = await resolveAutoModel(
      {
        ...baseParams,
        apiKind: 'chat_completions',
        efficientDecision: async () => ({
          ...sampleDecision,
          model: binaryModel,
          variant: 'instant',
        }),
      },
      zeroBalancePromise
    );

    expect(thinkingResult).toEqual({
      kind: 'ok',
      routingOutcome: 'auto',
      resolved: {
        model: binaryModel,
        reasoning: { enabled: true, effort: 'high' },
      },
    });
    expect(instantResult).toEqual({
      kind: 'ok',
      routingOutcome: 'auto',
      resolved: {
        model: binaryModel,
        reasoning: { enabled: false, effort: 'none' },
      },
    });
  });

  it('preserves legacy effort-only behavior when variant is absent', async () => {
    const withEffort = await resolveAutoModel(
      {
        ...baseParams,
        apiKind: 'chat_completions',
        efficientDecision: async () => ({ ...sampleDecision, reasoningEffort: 'high' }),
      },
      zeroBalancePromise
    );
    const withoutEffort = await resolveAutoModel(
      {
        ...baseParams,
        apiKind: 'chat_completions',
        efficientDecision: async () => sampleDecision,
      },
      zeroBalancePromise
    );
    const nullEffort = await resolveAutoModel(
      {
        ...baseParams,
        apiKind: 'chat_completions',
        efficientDecision: async () => ({ ...sampleDecision, reasoningEffort: null }),
      },
      zeroBalancePromise
    );

    expect(withEffort).toEqual({
      kind: 'ok',
      routingOutcome: 'auto',
      resolved: {
        model: 'anthropic/claude-haiku-4',
        reasoning: { enabled: true, effort: 'high' },
      },
    });
    expect(withoutEffort).toEqual({
      kind: 'ok',
      routingOutcome: 'auto',
      resolved: { model: 'anthropic/claude-haiku-4' },
    });
    expect(nullEffort).toEqual({
      kind: 'ok',
      routingOutcome: 'auto',
      resolved: { model: 'anthropic/claude-haiku-4' },
    });
  });

  it('still falls back when the decision model is a virtual auto model even with a variant', async () => {
    const result = await resolveAutoModel(
      {
        ...baseParams,
        apiKind: 'chat_completions',
        efficientDecision: async () => ({
          ...sampleDecision,
          model: KILO_AUTO_EFFICIENT_MODEL.id,
          variant: 'high',
        }),
      },
      zeroBalancePromise
    );

    expect(result).toEqual({
      kind: 'ok',
      resolved: efficientFallback,
      routingOutcome: 'fallback',
    });
  });
});

describe('resolveAutoModel — kilo-auto/frontier branch', () => {
  it('does not dispatch an unresolved fallback alias', async () => {
    resolveOpenRouterModelAlias.mockImplementationOnce(async id => id);
    const result = await resolveAutoModel(
      {
        ...baseParams,
        model: KILO_AUTO_FRONTIER_MODEL.id,
        apiKind: 'chat_completions',
        frontierDecision: async () => null,
      },
      zeroBalancePromise
    );

    expect(result).toEqual({ kind: 'auto_routing_unavailable' });
  });

  it.each(['code', 'architect', null] as const)(
    'uses the Frontier fallback without a decision for mode %s',
    async modeHeader => {
      const efficientDecision = jest.fn(async () => sampleDecision);
      const result = await resolveAutoModel(
        {
          ...baseParams,
          model: KILO_AUTO_FRONTIER_MODEL.id,
          modeHeader,
          apiKind: 'chat_completions',
          efficientDecision,
        },
        zeroBalancePromise
      );

      expect(result).toEqual({
        kind: 'ok',
        resolved: frontierFallback,
        routingOutcome: 'fallback',
      });
      expect(efficientDecision).not.toHaveBeenCalled();
    }
  );

  it('resolves the frontier decision without consulting efficient routing', async () => {
    const frontierDecision = jest.fn(async () => ({
      ...sampleDecision,
      model: 'anthropic/claude-sonnet-5',
      variant: 'xhigh',
    }));
    const efficientDecision = jest.fn(async () => sampleDecision);
    const result = await resolveAutoModel(
      {
        ...baseParams,
        model: KILO_AUTO_FRONTIER_MODEL.id,
        apiKind: 'chat_completions',
        frontierDecision,
        efficientDecision,
      },
      zeroBalancePromise
    );

    expect(result).toEqual({
      kind: 'ok',
      routingOutcome: 'auto',
      resolved: {
        model: 'anthropic/claude-sonnet-5',
        reasoning: { enabled: true, effort: 'xhigh' },
        verbosity: 'xhigh',
      },
    });
    expect(frontierDecision).toHaveBeenCalledTimes(1);
    expect(efficientDecision).not.toHaveBeenCalled();
  });

  it.each([
    ['missing frontier table', null],
    ['virtual model', { ...sampleDecision, model: KILO_AUTO_EFFICIENT_MODEL.id }],
    ['missing catalog variant', { ...sampleDecision, variant: 'missing-variant' }],
  ] as const)('uses the Frontier fallback for %s', async (_, decision) => {
    const result = await resolveAutoModel(
      {
        ...baseParams,
        model: KILO_AUTO_FRONTIER_MODEL.id,
        modeHeader: 'architect',
        apiKind: 'chat_completions',
        frontierDecision: async () => decision,
      },
      zeroBalancePromise
    );

    expect(result).toEqual({ kind: 'ok', resolved: frontierFallback, routingOutcome: 'fallback' });
  });

  it('returns auto_routing_unavailable when frontierDecision throws', async () => {
    const result = await resolveAutoModel(
      {
        ...baseParams,
        model: KILO_AUTO_FRONTIER_MODEL.id,
        apiKind: 'chat_completions',
        frontierDecision: async () => {
          throw new Error('upstream failure');
        },
      },
      zeroBalancePromise
    );

    expect(result).toEqual({ kind: 'auto_routing_unavailable' });
  });

  it('keeps efficient routing independent of a supplied frontier decision', async () => {
    const frontierDecision = jest.fn(async () => sampleDecision);
    const result = await resolveAutoModel(
      { ...baseParams, apiKind: 'chat_completions', frontierDecision },
      zeroBalancePromise
    );

    expect(result).toEqual({
      kind: 'ok',
      resolved: efficientFallback,
      routingOutcome: 'fallback',
    });
    expect(frontierDecision).not.toHaveBeenCalled();
  });
});

describe('resolveAutoModel — kilo-auto/free branch', () => {
  beforeEach(() => {
    mockedGetOpenRouterChatModelIds.mockResolvedValue(
      new Set(['poolside/laguna-s-2.1:free', 'nvidia/nemotron-3-ultra-550b-a55b:free'])
    );
    mockedGetConfiguredAutoFreeModels.mockResolvedValue([
      {
        model: 'nvidia/nemotron-3-ultra-550b-a55b:free',
        weight: 1,
        reasoning: { enabled: true, effort: 'high' },
      },
      {
        model: 'poolside/laguna-s-2.1:free',
        weight: 1,
        reasoning: { enabled: true, effort: 'high' },
      },
      { model: 'test/absent:free', weight: 1, reasoning: { enabled: true } },
    ]);
  });

  describe('session stickiness', () => {
    const stickyKey = autoFreeStickyKey('task-1');
    const freeParams = {
      ...baseParams,
      model: KILO_AUTO_FREE_MODEL.id,
      apiKind: 'chat_completions' as const,
      sessionId: 'task-1',
    };

    beforeEach(() => {
      mockedReadAutoFreeStickyModel.mockReset().mockResolvedValue(null);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('keeps a session on its remembered model without drawing again', async () => {
      const random = jest.spyOn(Math, 'random');
      const model = 'poolside/laguna-s-2.1:free';
      mockedReadAutoFreeStickyModel.mockResolvedValue(model);

      const result = await resolveAutoModel(freeParams, zeroBalancePromise);

      expect(mockedReadAutoFreeStickyModel).toHaveBeenCalledWith(stickyKey);
      expect(random).not.toHaveBeenCalled();
      expect(result).toEqual({
        kind: 'ok',
        resolved: { model, reasoning: { enabled: true, effort: 'high' } },
        autoFreeStickiness: { key: stickyKey, model },
      });
    });

    it('draws again on each miss for the same session', async () => {
      jest.spyOn(Math, 'random').mockReturnValueOnce(0).mockReturnValueOnce(0.9);
      for (const model of [
        'nvidia/nemotron-3-ultra-550b-a55b:free',
        'poolside/laguna-s-2.1:free',
      ]) {
        const result = await resolveAutoModel(freeParams, zeroBalancePromise);
        expect(result).toMatchObject({
          kind: 'ok',
          resolved: { model },
          autoFreeStickiness: { key: stickyKey, model },
        });
      }
    });

    it.each([
      ['no longer configured', 'retired/model:free'],
      ['configured but not eligible', 'test/absent:free'],
    ])('ignores a remembered model that is %s', async (_, remembered) => {
      mockedReadAutoFreeStickyModel.mockResolvedValue(remembered);
      const result = await resolveAutoModel(freeParams, zeroBalancePromise);
      if (result.kind !== 'ok') throw new Error('expected a routed result');
      expect(result.resolved.model).not.toBe(remembered);
      expect(result.autoFreeStickiness).toEqual({ key: stickyKey, model: result.resolved.model });
    });

    it('falls back for a pinned session when all configured weights are zero', async () => {
      const model = 'poolside/laguna-s-2.1:free';
      mockedReadAutoFreeStickyModel.mockResolvedValue(model);
      mockedGetConfiguredAutoFreeModels.mockResolvedValue([{ model, weight: 0, reasoning: {} }]);

      const result = await resolveAutoModel(freeParams, zeroBalancePromise);
      expect(result).toMatchObject({
        kind: 'ok',
        resolved: { model: 'openrouter/free' },
        autoFreeStickiness: { key: stickyKey, model: 'openrouter/free' },
      });
    });

    it('ignores a remembered model the caller is not allowed to use', async () => {
      mockedReadAutoFreeStickyModel.mockResolvedValue('nvidia/nemotron-3-ultra-550b-a55b:free');
      const result = await resolveAutoModel(
        {
          ...freeParams,
          isAutoFreeCandidateAllowed: async modelId => modelId === 'poolside/laguna-s-2.1:free',
        },
        zeroBalancePromise
      );
      expect(result).toMatchObject({
        kind: 'ok',
        resolved: { model: 'poolside/laguna-s-2.1:free' },
        autoFreeStickiness: { key: stickyKey, model: 'poolside/laguna-s-2.1:free' },
      });
    });

    it('draws independently without reading or pinning a model when there is no session', async () => {
      jest.spyOn(Math, 'random').mockReturnValueOnce(0).mockReturnValueOnce(0.9);
      const params = { ...freeParams, sessionId: null };
      const first = await resolveAutoModel(params, zeroBalancePromise);
      const second = await resolveAutoModel(params, zeroBalancePromise);

      expect(first).toMatchObject({
        kind: 'ok',
        resolved: { model: 'nvidia/nemotron-3-ultra-550b-a55b:free' },
      });
      expect(second).toMatchObject({
        kind: 'ok',
        resolved: { model: 'poolside/laguna-s-2.1:free' },
      });
      expect(mockedReadAutoFreeStickyModel).not.toHaveBeenCalled();
      expect(first).not.toHaveProperty('autoFreeStickiness');
      expect(second).not.toHaveProperty('autoFreeStickiness');
    });
  });

  it('excludes candidates denied by the effective organization policy', async () => {
    const isAutoFreeCandidateAllowed = jest.fn(
      async (modelId: string) => modelId === 'poolside/laguna-s-2.1:free'
    );

    const result = await resolveAutoModel(
      {
        ...baseParams,
        model: KILO_AUTO_FREE_MODEL.id,
        apiKind: 'chat_completions',
        isAutoFreeCandidateAllowed,
      },
      zeroBalancePromise
    );

    expect(result).toEqual({
      kind: 'ok',
      resolved: {
        model: 'poolside/laguna-s-2.1:free',
        reasoning: { enabled: true, effort: 'high' },
      },
    });
    expect(isAutoFreeCandidateAllowed).toHaveBeenCalledWith('poolside/laguna-s-2.1:free');
  });

  it('reports no free models when organization policy denies every candidate and the fallback', async () => {
    const isAutoFreeCandidateAllowed = jest.fn(async (_modelId: string) => false);
    const result = await resolveAutoModel(
      {
        ...baseParams,
        model: KILO_AUTO_FREE_MODEL.id,
        apiKind: 'chat_completions',
        isAutoFreeCandidateAllowed,
      },
      zeroBalancePromise
    );

    expect(result).toEqual({ kind: 'no_free_models_available' });
    expect(isAutoFreeCandidateAllowed).toHaveBeenCalledWith('openrouter/free');
  });

  it('falls back to openrouter/free when organization policy denies every configured model', async () => {
    const result = await resolveAutoModel(
      {
        ...baseParams,
        model: KILO_AUTO_FREE_MODEL.id,
        apiKind: 'chat_completions',
        isAutoFreeCandidateAllowed: async modelId => modelId === 'openrouter/free',
      },
      zeroBalancePromise
    );

    expect(result).toEqual({
      kind: 'ok',
      resolved: { model: 'openrouter/free', reasoning: { enabled: true } },
    });
  });

  it.each([
    ['nothing is configured', null],
    [
      'no configured model is available',
      [{ model: 'test/absent:free', weight: 1, reasoning: { enabled: true } }],
    ],
  ])('falls back to openrouter/free when %s', async (_, configuredModels) => {
    mockedGetConfiguredAutoFreeModels.mockResolvedValue(configuredModels);

    const result = await resolveAutoModel(
      { ...baseParams, model: KILO_AUTO_FREE_MODEL.id, apiKind: 'chat_completions' },
      zeroBalancePromise
    );

    expect(result).toEqual({
      kind: 'ok',
      resolved: { model: 'openrouter/free', reasoning: { enabled: true } },
    });
  });

  it('skips configured models that are unavailable', async () => {
    mockedGetConfiguredAutoFreeModels.mockResolvedValue([
      { model: 'test/absent:free', weight: 100, reasoning: { enabled: true } },
      { model: 'poolside/laguna-s-2.1:free', weight: 1, reasoning: { enabled: false } },
    ]);

    const result = await resolveAutoModel(
      { ...baseParams, model: KILO_AUTO_FREE_MODEL.id, apiKind: 'chat_completions' },
      zeroBalancePromise
    );

    expect(result).toEqual({
      kind: 'ok',
      resolved: { model: 'poolside/laguna-s-2.1:free', reasoning: { enabled: false } },
    });
  });

  it('routes around a free model cooling down on every gateway that serves it', async () => {
    mockedGetConfiguredAutoFreeModels.mockResolvedValue([
      { model: 'nvidia/nemotron-3-ultra-550b-a55b:free', weight: 100, reasoning: {} },
      { model: 'poolside/laguna-s-2.1:free', weight: 1, reasoning: { enabled: true } },
    ]);
    mockedGetFreeModelCooldownGateways.mockResolvedValueOnce(
      new Map([
        ['nvidia/nemotron-3-ultra-550b-a55b:free', new Set<FreeModelGateway>(['openrouter'])],
      ])
    );

    const result = await resolveAutoModel(
      { ...baseParams, model: KILO_AUTO_FREE_MODEL.id, apiKind: 'chat_completions' },
      zeroBalancePromise
    );

    expect(result).toEqual({
      kind: 'ok',
      resolved: { model: 'poolside/laguna-s-2.1:free', reasoning: { enabled: true } },
    });
  });

  it('ignores a remembered sticky model that is cooling down', async () => {
    mockedGetConfiguredAutoFreeModels.mockResolvedValue([
      { model: 'nvidia/nemotron-3-ultra-550b-a55b:free', weight: 1, reasoning: {} },
      { model: 'poolside/laguna-s-2.1:free', weight: 1, reasoning: {} },
    ]);
    mockedReadAutoFreeStickyModel.mockReset().mockResolvedValueOnce('poolside/laguna-s-2.1:free');
    mockedGetFreeModelCooldownGateways.mockResolvedValueOnce(
      new Map([['poolside/laguna-s-2.1:free', new Set<FreeModelGateway>(['openrouter'])]])
    );

    const result = await resolveAutoModel(
      {
        ...baseParams,
        model: KILO_AUTO_FREE_MODEL.id,
        apiKind: 'chat_completions',
        sessionId: 'task-1',
      },
      zeroBalancePromise
    );

    expect(result).toMatchObject({
      kind: 'ok',
      resolved: { model: 'nvidia/nemotron-3-ultra-550b-a55b:free' },
    });
  });

  it('keeps a candidate when only one of its gateways is cooling down', async () => {
    mockedGetOpenRouterChatModelIds.mockResolvedValue(new Set(['dual/model:free']));
    mockedGetConfiguredAutoFreeModels.mockResolvedValue([
      { model: 'dual/model:free', weight: 1, reasoning: { enabled: true } },
    ]);
    mockedGetFreeModelCooldownGateways.mockResolvedValueOnce(
      new Map([['dual/model:free', new Set<FreeModelGateway>(['openrouter'])]])
    );

    const result = await resolveAutoModel(
      {
        ...baseParams,
        model: KILO_AUTO_FREE_MODEL.id,
        apiKind: 'chat_completions',
        getAutoFreeRouteGateways: async () => ({ openRouter: true, vercel: true }),
      },
      zeroBalancePromise
    );

    expect(result).toEqual({
      kind: 'ok',
      resolved: { model: 'dual/model:free', reasoning: { enabled: true } },
    });
  });

  it('skips a candidate with a healthy OpenRouter route when the organization disables OpenRouter', async () => {
    mockedGetOpenRouterChatModelIds.mockResolvedValue(
      new Set(['dual/model:free', 'poolside/laguna-s-2.1:free'])
    );
    mockedGetConfiguredAutoFreeModels.mockResolvedValue([
      { model: 'dual/model:free', weight: 100, reasoning: { enabled: true } },
      { model: 'poolside/laguna-s-2.1:free', weight: 1, reasoning: { enabled: true } },
    ]);
    mockedGetFreeModelCooldownGateways.mockResolvedValueOnce(
      new Map([['dual/model:free', new Set<FreeModelGateway>(['vercel'])]])
    );
    const random = jest.spyOn(Math, 'random').mockReturnValue(0);

    const result = await resolveAutoModel(
      {
        ...baseParams,
        model: KILO_AUTO_FREE_MODEL.id,
        apiKind: 'chat_completions',
        openRouterDisabled: true,
        getAutoFreeRouteGateways: async () => ({ openRouter: false, vercel: true }),
      },
      zeroBalancePromise
    );
    random.mockRestore();

    expect(result).toEqual({
      kind: 'ok',
      resolved: { model: 'poolside/laguna-s-2.1:free', reasoning: { enabled: true } },
    });
  });

  it('treats a cooling Vercel-opted-out candidate as unhealthy when OpenRouter is disabled', async () => {
    mockedGetOpenRouterChatModelIds.mockResolvedValue(
      new Set(['dual/model:free', 'poolside/laguna-s-2.1:free'])
    );
    mockedGetConfiguredAutoFreeModels.mockResolvedValue([
      { model: 'dual/model:free', weight: 100, reasoning: { enabled: true } },
      { model: 'poolside/laguna-s-2.1:free', weight: 1, reasoning: { enabled: true } },
    ]);
    mockedGetFreeModelCooldownGateways.mockResolvedValueOnce(
      new Map([['dual/model:free', new Set<FreeModelGateway>(['vercel'])]])
    );
    const random = jest.spyOn(Math, 'random').mockReturnValue(0);

    const result = await resolveAutoModel(
      {
        ...baseParams,
        model: KILO_AUTO_FREE_MODEL.id,
        apiKind: 'chat_completions',
        openRouterDisabled: true,
        getAutoFreeRouteGateways: async () => ({ openRouter: false, vercel: false }),
      },
      zeroBalancePromise
    );
    random.mockRestore();

    expect(result).toEqual({
      kind: 'ok',
      resolved: { model: 'poolside/laguna-s-2.1:free', reasoning: { enabled: true } },
    });
  });

  it('keeps policy-allowed candidates and attempts upstream when every candidate is cooling down', async () => {
    mockedGetConfiguredAutoFreeModels.mockResolvedValue([
      { model: 'poolside/laguna-s-2.1:free', weight: 1, reasoning: { enabled: true } },
    ]);
    const isAutoFreeCandidateAllowed = jest.fn(
      async (modelId: string) => modelId === 'poolside/laguna-s-2.1:free'
    );
    mockedGetFreeModelCooldownGateways.mockResolvedValueOnce(
      new Map([['poolside/laguna-s-2.1:free', new Set<FreeModelGateway>(['openrouter'])]])
    );

    const result = await resolveAutoModel(
      {
        ...baseParams,
        model: KILO_AUTO_FREE_MODEL.id,
        apiKind: 'chat_completions',
        isAutoFreeCandidateAllowed,
      },
      zeroBalancePromise
    );

    expect(result).toEqual({
      kind: 'ok',
      resolved: { model: 'poolside/laguna-s-2.1:free', reasoning: { enabled: true } },
    });
    expect(isAutoFreeCandidateAllowed).toHaveBeenCalledWith('poolside/laguna-s-2.1:free');
  });

  it('skips openrouter/free fallback when effective provider preferences reject it', async () => {
    mockedGetConfiguredAutoFreeModels.mockResolvedValue([
      { model: 'poolside/laguna-s-2.1:free', weight: 1, reasoning: { enabled: true } },
    ]);
    mockedGetFreeModelCooldownGateways.mockResolvedValueOnce(
      new Map([['poolside/laguna-s-2.1:free', new Set<FreeModelGateway>(['openrouter'])]])
    );

    const result = await resolveAutoModel(
      {
        ...baseParams,
        model: KILO_AUTO_FREE_MODEL.id,
        apiKind: 'chat_completions',
        getAutoFreeRouteGateways: async modelId => ({
          openRouter: modelId === 'poolside/laguna-s-2.1:free',
          vercel: false,
        }),
      },
      zeroBalancePromise
    );

    expect(result).toEqual({
      kind: 'ok',
      resolved: { model: 'poolside/laguna-s-2.1:free', reasoning: { enabled: true } },
    });
  });

  it('selects a healthy openrouter/free fallback when every configured candidate is cooling', async () => {
    mockedGetConfiguredAutoFreeModels.mockResolvedValue([
      { model: 'poolside/laguna-s-2.1:free', weight: 1, reasoning: { enabled: true } },
    ]);
    mockedGetFreeModelCooldownGateways.mockResolvedValueOnce(
      new Map([['poolside/laguna-s-2.1:free', new Set<FreeModelGateway>(['openrouter'])]])
    );

    const result = await resolveAutoModel(
      {
        ...baseParams,
        model: KILO_AUTO_FREE_MODEL.id,
        apiKind: 'chat_completions',
      },
      zeroBalancePromise
    );

    expect(result).toEqual({
      kind: 'ok',
      resolved: { model: 'openrouter/free', reasoning: { enabled: true } },
    });
    expect(mockedGetFreeModelCooldownGateways).toHaveBeenLastCalledWith([
      'poolside/laguna-s-2.1:free',
      'openrouter/free',
    ]);
  });

  it('keeps policy-allowed candidates when the openrouter/free fallback is also cooling', async () => {
    mockedGetConfiguredAutoFreeModels.mockResolvedValue([
      { model: 'poolside/laguna-s-2.1:free', weight: 1, reasoning: { enabled: true } },
    ]);
    mockedGetFreeModelCooldownGateways.mockResolvedValueOnce(
      new Map([
        ['poolside/laguna-s-2.1:free', new Set<FreeModelGateway>(['openrouter'])],
        ['openrouter/free', new Set<FreeModelGateway>(['openrouter'])],
      ])
    );

    const result = await resolveAutoModel(
      {
        ...baseParams,
        model: KILO_AUTO_FREE_MODEL.id,
        apiKind: 'chat_completions',
      },
      zeroBalancePromise
    );

    expect(result).toEqual({
      kind: 'ok',
      resolved: { model: 'poolside/laguna-s-2.1:free', reasoning: { enabled: true } },
    });
  });

  it('treats a candidate as unhealthy when OpenRouter endpoints reject the effective provider restrictions', async () => {
    mockedGetOpenRouterChatModelIds.mockResolvedValue(
      new Set(['dual/model:free', 'poolside/laguna-s-2.1:free'])
    );
    mockedGetConfiguredAutoFreeModels.mockResolvedValue([
      { model: 'dual/model:free', weight: 100, reasoning: { enabled: true } },
      { model: 'poolside/laguna-s-2.1:free', weight: 1, reasoning: { enabled: true } },
    ]);
    mockedGetFreeModelCooldownGateways.mockResolvedValueOnce(
      new Map([['dual/model:free', new Set<FreeModelGateway>(['vercel'])]])
    );
    const getAutoFreeRouteGateways = jest.fn(async (modelId: string) =>
      modelId === 'dual/model:free'
        ? { openRouter: false, vercel: true }
        : { openRouter: true, vercel: false }
    );
    const random = jest.spyOn(Math, 'random').mockReturnValue(0);

    const result = await resolveAutoModel(
      {
        ...baseParams,
        model: KILO_AUTO_FREE_MODEL.id,
        apiKind: 'chat_completions',
        getAutoFreeRouteGateways,
      },
      zeroBalancePromise
    );
    random.mockRestore();

    expect(result).toEqual({
      kind: 'ok',
      resolved: { model: 'poolside/laguna-s-2.1:free', reasoning: { enabled: true } },
    });
    expect(getAutoFreeRouteGateways).toHaveBeenCalledWith('dual/model:free');
  });

  it('does not treat Vercel as a failover for a cooling OpenRouter-preferred candidate', async () => {
    mockedGetOpenRouterChatModelIds.mockResolvedValue(
      new Set(['dual/model:free', 'poolside/laguna-s-2.1:free'])
    );
    mockedGetConfiguredAutoFreeModels.mockResolvedValue([
      { model: 'dual/model:free', weight: 100, reasoning: { enabled: true } },
      { model: 'poolside/laguna-s-2.1:free', weight: 1, reasoning: { enabled: true } },
    ]);
    mockedGetFreeModelCooldownGateways.mockResolvedValueOnce(
      new Map([['dual/model:free', new Set<FreeModelGateway>(['openrouter'])]])
    );
    const random = jest.spyOn(Math, 'random').mockReturnValue(0);

    const result = await resolveAutoModel(
      {
        ...baseParams,
        model: KILO_AUTO_FREE_MODEL.id,
        apiKind: 'chat_completions',
        getAutoFreeRouteGateways: async () => ({ openRouter: true, vercel: false }),
      },
      zeroBalancePromise
    );
    random.mockRestore();

    expect(result).toEqual({
      kind: 'ok',
      resolved: { model: 'poolside/laguna-s-2.1:free', reasoning: { enabled: true } },
    });
  });
});

describe('resolveAutoModel — Organization Auto branch', () => {
  it('uses the platform decision when Organization Auto targets Balanced after cutover', async () => {
    const result = await resolveAutoModel(
      {
        ...baseParams,
        model: ORG_AUTO_MODEL.id,
        apiKind: 'chat_completions',
        efficientDecision: async () => sampleDecision,
        organizationContext: Promise.resolve({
          organizationId: 'org-1',
          plan: 'enterprise',
          settings: {
            default_model: ORG_AUTO_MODEL.id,
            org_auto_model: { routes: {}, fallback_model: KILO_AUTO_BALANCED_MODEL.id },
          },
        }),
      },
      zeroBalancePromise
    );
    expect(result).toEqual({
      kind: 'ok',
      routingOutcome: 'auto',
      resolved: { model: sampleDecision.model },
      routingTarget: KILO_AUTO_BALANCED_MODEL.id,
    });
  });

  it('uses exact built-in alias routes before canonical fallback routes', async () => {
    const result = await resolveAutoModel(
      {
        ...baseParams,
        model: ORG_AUTO_MODEL.id,
        modeHeader: 'build',
        apiKind: 'chat_completions',
        organizationContext: Promise.resolve({
          organizationId: 'org-1',
          plan: 'enterprise',
          settings: {
            default_model: ORG_AUTO_MODEL.id,
            org_auto_model: {
              routes: {
                code: 'kilo-auto/frontier',
                build: 'kilo-auto/small',
              },
              fallback_model: 'kilo-auto/balanced',
            },
          },
        }),
      },
      zeroBalancePromise
    );

    expect(result).toMatchObject({
      kind: 'ok',
      routingTarget: 'kilo-auto/small',
    });
  });

  it('uses exact plan routes before architect fallback routes', async () => {
    const result = await resolveAutoModel(
      {
        ...baseParams,
        model: ORG_AUTO_MODEL.id,
        modeHeader: 'plan',
        apiKind: 'chat_completions',
        frontierDecision: async () => sampleDecision,
        organizationContext: Promise.resolve({
          organizationId: 'org-1',
          plan: 'enterprise',
          settings: {
            default_model: ORG_AUTO_MODEL.id,
            org_auto_model: {
              routes: {
                architect: 'kilo-auto/balanced',
                plan: 'kilo-auto/frontier',
              },
              fallback_model: 'kilo-auto/balanced',
            },
          },
        }),
      },
      zeroBalancePromise
    );

    expect(result).toEqual({
      kind: 'ok',
      routingOutcome: 'auto',
      resolved: { model: sampleDecision.model },
      routingTarget: 'kilo-auto/frontier',
    });
  });

  it('uses the Frontier fallback within the configured organization route', async () => {
    const result = await resolveAutoModel(
      {
        ...baseParams,
        model: ORG_AUTO_MODEL.id,
        modeHeader: 'code',
        apiKind: 'chat_completions',
        frontierDecision: async () => null,
        organizationContext: Promise.resolve({
          organizationId: 'org-1',
          plan: 'enterprise',
          settings: {
            default_model: ORG_AUTO_MODEL.id,
            org_auto_model: {
              routes: { code: 'kilo-auto/frontier' },
              fallback_model: 'kilo-auto/balanced',
            },
          },
        }),
      },
      zeroBalancePromise
    );

    expect(result).toEqual({
      kind: 'ok',
      resolved: frontierFallback,
      routingOutcome: 'fallback',
      routingTarget: 'kilo-auto/frontier',
    });
  });

  it('falls build back to the canonical code route', async () => {
    const result = await resolveAutoModel(
      {
        ...baseParams,
        model: ORG_AUTO_MODEL.id,
        modeHeader: 'build',
        apiKind: 'chat_completions',
        frontierDecision: async () => sampleDecision,
        organizationContext: Promise.resolve({
          organizationId: 'org-1',
          plan: 'enterprise',
          settings: {
            default_model: ORG_AUTO_MODEL.id,
            org_auto_model: {
              routes: { code: 'kilo-auto/frontier' },
              fallback_model: 'kilo-auto/balanced',
            },
          },
        }),
      },
      zeroBalancePromise
    );

    expect(result).toMatchObject({
      kind: 'ok',
      routingTarget: 'kilo-auto/frontier',
    });
  });

  it('does not fall canonical code back to a build route', async () => {
    const result = await resolveAutoModel(
      {
        ...baseParams,
        model: ORG_AUTO_MODEL.id,
        modeHeader: 'code',
        apiKind: 'chat_completions',
        organizationContext: Promise.resolve({
          organizationId: 'org-1',
          plan: 'enterprise',
          settings: {
            default_model: ORG_AUTO_MODEL.id,
            org_auto_model: {
              routes: { build: 'kilo-auto/frontier' },
              fallback_model: 'kilo-auto/balanced',
            },
          },
        }),
      },
      zeroBalancePromise
    );

    expect(result).toMatchObject({
      kind: 'ok',
      routingTarget: 'kilo-auto/balanced',
    });
  });

  it('falls plan back to architect without falling architect back to plan', async () => {
    const settings = {
      default_model: ORG_AUTO_MODEL.id,
      org_auto_model: {
        routes: { architect: 'kilo-auto/frontier', plan: 'kilo-auto/small' },
        fallback_model: 'kilo-auto/balanced',
      },
    };
    const planResult = await resolveAutoModel(
      {
        ...baseParams,
        model: ORG_AUTO_MODEL.id,
        modeHeader: 'plan',
        apiKind: 'chat_completions',
        frontierDecision: async () => sampleDecision,
        organizationContext: Promise.resolve({
          organizationId: 'org-1',
          plan: 'enterprise',
          settings: {
            ...settings,
            org_auto_model: {
              ...settings.org_auto_model,
              routes: { architect: 'kilo-auto/frontier' },
            },
          },
        }),
      },
      zeroBalancePromise
    );
    const architectResult = await resolveAutoModel(
      {
        ...baseParams,
        model: ORG_AUTO_MODEL.id,
        modeHeader: 'architect',
        apiKind: 'chat_completions',
        organizationContext: Promise.resolve({
          organizationId: 'org-1',
          plan: 'enterprise',
          settings: {
            ...settings,
            org_auto_model: { ...settings.org_auto_model, routes: { plan: 'kilo-auto/small' } },
          },
        }),
      },
      zeroBalancePromise
    );

    expect(planResult).toMatchObject({ kind: 'ok', routingTarget: 'kilo-auto/frontier' });
    expect(architectResult).toMatchObject({ kind: 'ok', routingTarget: 'kilo-auto/balanced' });
  });

  it('uses the configured fallback when no mode route exists', async () => {
    const result = await resolveAutoModel(
      {
        ...baseParams,
        model: ORG_AUTO_MODEL.id,
        modeHeader: 'custom-mode',
        apiKind: 'chat_completions',
        organizationContext: Promise.resolve({
          organizationId: 'org-1',
          plan: 'enterprise',
          settings: {
            default_model: ORG_AUTO_MODEL.id,
            org_auto_model: {
              routes: {},
              fallback_model: 'kilo-auto/balanced',
            },
          },
        }),
      },
      zeroBalancePromise
    );

    expect(result).toEqual({
      kind: 'ok',
      routingOutcome: 'fallback',
      resolved: efficientFallback,
      routingTarget: 'kilo-auto/balanced',
    });
  });

  it('rejects Organization Auto without an organization context', async () => {
    const result = await resolveAutoModel(
      {
        ...baseParams,
        model: ORG_AUTO_MODEL.id,
        apiKind: 'chat_completions',
      },
      zeroBalancePromise
    );

    expect(result).toEqual({
      kind: 'organization_auto_configuration_error',
      message: 'Organization Auto is not available for this account.',
    });
  });

  it('rejects direct Organization Auto requests after it is disabled', async () => {
    const result = await resolveAutoModel(
      {
        ...baseParams,
        model: ORG_AUTO_MODEL.id,
        apiKind: 'chat_completions',
        organizationContext: Promise.resolve({
          organizationId: 'org-1',
          plan: 'enterprise',
          settings: {
            default_model: 'kilo-auto/balanced',
            org_auto_model: {
              routes: {},
              fallback_model: 'kilo-auto/balanced',
            },
          },
        }),
      },
      zeroBalancePromise
    );

    expect(result).toEqual({
      kind: 'organization_auto_configuration_error',
      message: 'Organization Auto is not enabled for this organization.',
    });
  });

  it('rejects self-referential route targets at runtime', async () => {
    const result = await resolveAutoModel(
      {
        ...baseParams,
        model: ORG_AUTO_MODEL.id,
        modeHeader: 'code',
        apiKind: 'chat_completions',
        organizationContext: Promise.resolve({
          organizationId: 'org-1',
          plan: 'enterprise',
          settings: {
            default_model: ORG_AUTO_MODEL.id,
            org_auto_model: {
              routes: { code: ORG_AUTO_MODEL.id },
              fallback_model: 'kilo-auto/balanced',
            },
          },
        }),
      },
      zeroBalancePromise
    );

    expect(result).toEqual({
      kind: 'organization_auto_configuration_error',
      message: 'Organization Auto cannot target itself.',
    });
  });

  it('validates the route target against the US replica', async () => {
    const { getEnhancedOpenRouterModels: mockedGetEnhancedOpenRouterModels } = jest.requireMock<{
      getEnhancedOpenRouterModels: jest.Mock<
        (options: { countryCode: string | null; fromDb?: object }) => Promise<unknown>
      >;
    }>('@kilocode/web-shared/lib/ai-gateway/providers/openrouter');
    mockedGetEnhancedOpenRouterModels.mockResolvedValue({
      data: [{ id: 'moonshotai/kimi-k2.6' }],
    } as never);

    const result = await resolveAutoModel(
      {
        ...baseParams,
        model: ORG_AUTO_MODEL.id,
        apiKind: 'chat_completions',
        organizationContext: Promise.resolve({
          organizationId: 'org-1',
          plan: 'enterprise',
          settings: {
            default_model: ORG_AUTO_MODEL.id,
            org_auto_model: { routes: {}, fallback_model: 'moonshotai/kimi-k2.6' },
          },
        }),
      },
      zeroBalancePromise
    );

    expect(result).toEqual({
      kind: 'ok',
      resolved: { model: 'moonshotai/kimi-k2.6' },
      routingTarget: 'moonshotai/kimi-k2.6',
    });
    expect(mockedGetEnhancedOpenRouterModels).toHaveBeenCalledWith({
      countryCode: null,
      fromDb: readDb,
    });
  });
});

describe('resolveAutoModel — custom routers', () => {
  const haiku = 'anthropic/claude-haiku-4.5';
  const customDecision: AutoRoutingDecision = {
    ...sampleDecision,
    model: haiku,
    entry: { kind: 'gateway', model: haiku },
    variant: 'max',
    stale: false,
    fallback: false,
  };
  const orgRouter: CustomRouterDefinition = {
    id: '00000000-0000-4000-8000-000000000002',
    ownerType: 'org',
    ownerId: 'org-1',
    slug: 'team',
    name: 'Team',
    baseRouter: 'efficient',
    mode: 'cost_per_accuracy',
    entries: [{ kind: 'gateway', model: haiku }],
    defaultEntryKey: `gateway:${haiku}`,
  };
  const okDecide = () =>
    jest.fn(async (_reference: CustomRouterReference): Promise<CustomRouterResolution> => ({
      kind: 'ok',
      decision: customDecision,
    }));

  function resolveCustom(
    model: string,
    customRouterDecision: (reference: CustomRouterReference) => Promise<CustomRouterResolution>
  ) {
    return resolveAutoModel(
      {
        ...baseParams,
        model,
        apiKind: 'chat_completions',
        efficientDecision: async () => sampleDecision,
        customRouterDecision,
      },
      zeroBalancePromise
    );
  }

  beforeEach(() => {
    mockedFindCustomRouter.mockReset();
  });

  it('serves the worker decision with its exact catalog variant', async () => {
    const decide = okDecide();

    const result = await resolveCustom('kilo-auto/custom/org/team', decide);

    expect(decide).toHaveBeenCalledWith({ scope: 'org', slug: 'team' });
    expect(result).toEqual({
      kind: 'ok',
      resolved: { model: haiku, reasoning: { enabled: true, effort: 'max' }, verbosity: 'max' },
    });
  });

  it('parses personal router ids', async () => {
    const decide = okDecide();

    await resolveCustom('kilo-auto/custom/mine', decide);

    expect(decide).toHaveBeenCalledWith({ scope: 'user', slug: 'mine' });
  });

  it.each(['kilo-auto/custom/org', 'kilo-auto/custom/Not_A_Slug', 'kilo-auto/custom/'])(
    'answers router_not_found for the invalid id %s without deciding',
    async model => {
      const decide = okDecide();

      expect(await resolveCustom(model, decide)).toEqual({
        kind: 'custom_router_error',
        code: 'router_not_found',
        message: 'Custom router not found',
      });
      expect(decide).not.toHaveBeenCalled();
    }
  );

  it('surfaces worker rejections instead of a fallback model', async () => {
    const result = await resolveCustom('kilo-auto/custom/mine', async () => ({
      kind: 'rejected',
      code: 'custom_router_unavailable',
      message: 'No entry of this custom router is available to this client',
    }));

    expect(result).toEqual({
      kind: 'custom_router_error',
      code: 'custom_router_unavailable',
      message: 'No entry of this custom router is available to this client',
    });
  });

  it('reports an unreachable worker as unavailable instead of the balanced fallback', async () => {
    const result = await resolveCustom('kilo-auto/custom/mine', async () => ({
      kind: 'unavailable',
    }));

    expect(result).toEqual({ kind: 'auto_routing_unavailable' });
  });

  it('refuses a decision variant missing from the catalog instead of serving defaults', async () => {
    const result = await resolveCustom('kilo-auto/custom/mine', async () => ({
      kind: 'ok',
      decision: {
        ...customDecision,
        model: 'anthropic/claude-sonnet-5',
        entry: { kind: 'gateway', model: 'anthropic/claude-sonnet-5' },
        variant: 'thinking',
      },
    }));

    expect(result).toMatchObject({
      kind: 'custom_router_error',
      code: 'custom_router_unavailable',
    });
  });

  it('resolves an Organization Auto route to an organization custom router', async () => {
    mockedFindCustomRouter.mockResolvedValue(orgRouter);
    const decide = okDecide();

    const result = await resolveAutoModel(
      {
        ...baseParams,
        model: ORG_AUTO_MODEL.id,
        modeHeader: 'code',
        apiKind: 'chat_completions',
        customRouterDecision: decide,
        organizationContext: Promise.resolve({
          organizationId: 'org-1',
          plan: 'enterprise',
          settings: {
            default_model: ORG_AUTO_MODEL.id,
            model_deny_list: ['openai/gpt-4o'],
            org_auto_model: {
              routes: { code: 'kilo-auto/custom/org/team' },
              fallback_model: 'kilo-auto/balanced',
            },
          },
        }),
      },
      zeroBalancePromise
    );

    expect(mockedFindCustomRouter).toHaveBeenCalledWith(
      { type: 'org', id: 'org-1' },
      'team',
      expect.anything()
    );
    expect(decide).toHaveBeenCalledWith({ scope: 'org', slug: 'team' });
    expect(result).toEqual({
      kind: 'ok',
      resolved: { model: haiku, reasoning: { enabled: true, effort: 'max' }, verbosity: 'max' },
      routingTarget: 'kilo-auto/custom/org/team',
    });
  });

  it.each([
    ['a personal router', 'kilo-auto/custom/mine'],
    ['a router of another organization', 'kilo-auto/custom/org/team'],
  ])('rejects an Organization Auto route to %s', async (_name, target) => {
    mockedFindCustomRouter.mockResolvedValue(null);
    const decide = okDecide();

    const result = await resolveAutoModel(
      {
        ...baseParams,
        model: ORG_AUTO_MODEL.id,
        modeHeader: 'code',
        apiKind: 'chat_completions',
        customRouterDecision: decide,
        organizationContext: Promise.resolve({
          organizationId: 'org-1',
          plan: 'enterprise',
          settings: {
            default_model: ORG_AUTO_MODEL.id,
            org_auto_model: { routes: { code: target }, fallback_model: 'kilo-auto/balanced' },
          },
        }),
      },
      zeroBalancePromise
    );

    expect(result).toMatchObject({ kind: 'organization_auto_configuration_error' });
    expect(decide).not.toHaveBeenCalled();
  });
});

describe('applyResolvedAutoModel', () => {
  it('replaces reasoning_effort with the resolved reasoning config for chat completions', async () => {
    const request: GatewayRequest = {
      kind: 'chat_completions',
      body: {
        model: KILO_AUTO_FRONTIER_MODEL.id,
        messages: [],
        reasoning_effort: 'high',
      },
    };

    await applyResolvedAutoModel(
      {
        ...baseParams,
        model: KILO_AUTO_FRONTIER_MODEL.id,
        modeHeader: 'code',
        apiKind: 'chat_completions',
        frontierDecision: async () => ({
          ...sampleDecision,
          reasoningEffort: 'high',
        }),
      },
      request,
      zeroBalancePromise
    );

    expect(request.body).toMatchObject({
      model: sampleDecision.model,
      reasoning: { enabled: true, effort: 'high' },
    });
    expect(request.body).not.toHaveProperty('reasoning_effort');
  });

  it('keeps reasoning_effort for chat completions when no reasoning config is resolved', async () => {
    const request: GatewayRequest = {
      kind: 'chat_completions',
      body: {
        model: KILO_AUTO_EFFICIENT_MODEL.id,
        messages: [],
        reasoning_effort: 'high',
      },
    };

    await applyResolvedAutoModel(
      {
        ...baseParams,
        apiKind: 'chat_completions',
        efficientDecision: async () => sampleDecision,
      },
      request,
      zeroBalancePromise
    );

    expect(request.body).toMatchObject({
      model: sampleDecision.model,
      reasoning_effort: 'high',
    });
    expect(request.body).not.toHaveProperty('reasoning');
  });
});

describe('applyResolvedModel for generate_content', () => {
  function request(): Extract<GatewayRequest, { kind: 'generate_content' }> {
    return { kind: 'generate_content', body: { model: 'kilo-auto/frontier', contents: [] } };
  }

  it.each([
    [{ enabled: false }, { thinkingBudget: 0 }],
    [{ effort: 'none' as const }, { thinkingBudget: 0 }],
    [{ effort: 'low' as const }, { includeThoughts: true, thinkingLevel: 'LOW' }],
    [{ effort: 'xhigh' as const }, { includeThoughts: true, thinkingLevel: 'HIGH' }],
    [{ effort: 'max' as const }, { includeThoughts: true, thinkingLevel: 'HIGH' }],
  ])('maps reasoning %j to the thinking config %j', (reasoning, thinkingConfig) => {
    const gatewayRequest = request();
    applyResolvedModel(gatewayRequest, { model: 'google/gemini-4-argon', reasoning });
    expect(gatewayRequest.body).toMatchObject({
      model: 'google/gemini-4-argon',
      generationConfig: { thinkingConfig },
    });
  });
});
