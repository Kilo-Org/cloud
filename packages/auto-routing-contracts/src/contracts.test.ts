import { describe, expect, it } from 'vitest';
import * as z from 'zod';
import {
  AutoRoutingClassifierAnalyticsResponseSchema,
  AutoRoutingClassifierModelResponseSchema,
  AutoRoutingDecisionResponseSchema,
  AutoRoutingDecisionSchema,
  AutoRoutingModeOwnerQuerySchema,
  AutoRoutingModeResponseSchema,
  ClassifierSubtaskTypeSchema,
  ClassifierTaskTypeSchema,
  DECISION_TIMING_PHASES,
  MirrorPayloadSchema,
  RoutingConstraintsSchema,
  UpdateClassifierModelRequestSchema,
  UpdateAutoRoutingModeRequestSchema,
  buildRoutingConstraints,
  detectRequiredInputModalities,
  estimateRoutingTokens,
  resolveVariantIdentity,
} from './index';
import type { RoutingConstraints } from './index';
import {
  BENCHMARK_SCHEDULER_SETTING_KEYS,
  BenchmarkConfigSchema,
  BenchmarkConfigAdminLegacyFieldsSchema,
  BenchmarkRunAdminLegacyFieldsSchema,
  BenchmarkRunSummariesResponseSchema,
  BenchmarkRunsResponseSchema,
  BenchmarkDeciderModelSchema,
  BenchmarkModelSummarySchema,
  BenchmarkModelTotalsSchema,
  BenchmarkSchedulerConfigResponseSchema,
  BenchmarkSchedulerOverridesSchema,
  DEFAULT_BENCHMARK_ORG_ID,
  DEFAULT_BENCHMARK_USER_ID,
  RegisterBenchmarkProfilesRequestSchema,
  RefreshBenchmarkProfilesRequestSchema,
  SyncBenchmarkSubscriptionsRequestSchema,
  buildBenchmarkModelTotals,
  compareBenchmarkModelTotals,
  resolveBenchmarkIdentity,
} from './benchmark';
import { benchmarkEffortsForVariantKeys, resolveConcreteCatalogModel } from './reasoning-variants';
import { POLICY_SETTING_VALUE_DEFAULTS } from './policy-settings';
import {
  CustomRouterAliasTargetsSchema,
  MAX_CUSTOM_ROUTER_ENTRIES,
  poolAliasTargets,
} from './custom-router';

describe('decision timing phases', () => {
  it('exposes the canonical ordered phase keys without duplicates', () => {
    expect(DECISION_TIMING_PHASES).toEqual([
      'capabilitiesMs',
      'tableMs',
      'prepMs',
      'cacheReadMs',
      'classifierMs',
      'totalMs',
    ]);
    expect(new Set(DECISION_TIMING_PHASES).size).toBe(DECISION_TIMING_PHASES.length);
  });
});

describe('platform routing mode contracts', () => {
  it.each(['user', 'org'] as const)(
    'preserves %s mode overrides and null inheritance',
    ownerType => {
      const owner = { ownerType, ownerId: 'owner-1' };
      expect(AutoRoutingModeOwnerQuerySchema.parse(owner)).toEqual(owner);
      for (const mode of ['cost_per_accuracy', 'best_accuracy', 'cheapest', null] as const) {
        expect(UpdateAutoRoutingModeRequestSchema.parse({ ...owner, mode })).toEqual({
          ...owner,
          mode,
        });
        const response = {
          ...owner,
          mode: mode ?? 'cost_per_accuracy',
          configuredMode: mode,
          defaultMode: 'cost_per_accuracy',
        };
        expect(AutoRoutingModeResponseSchema.parse(response)).toEqual(response);
      }
    }
  );

  it('rejects missing modes, unknown modes, and invalid owner identities', () => {
    const owner = { ownerType: 'user', ownerId: 'owner-1' };
    expect(UpdateAutoRoutingModeRequestSchema.safeParse(owner).success).toBe(false);
    expect(
      UpdateAutoRoutingModeRequestSchema.safeParse({ ...owner, mode: 'fastest' }).success
    ).toBe(false);
    expect(
      UpdateAutoRoutingModeRequestSchema.safeParse({ ...owner, ownerType: 'platform', mode: null })
        .success
    ).toBe(false);
    expect(
      UpdateAutoRoutingModeRequestSchema.safeParse({ ...owner, ownerId: ' ', mode: null }).success
    ).toBe(false);
  });
});

describe('auto routing contracts', () => {
  it('validates the cross-service request and response contracts', () => {
    const normalizedInput = {
      apiKind: 'chat_completions',
      requestedModel: 'kilo-auto/free',
      systemPromptPrefix: 'You are Kilo Code.',
      userPromptPrefix: 'Add parser tests.',
      latestUserPromptPrefix: null,
      messageCount: 2,
      hasTools: false,
      stream: true,
      providerHints: { provider: null, providerOptions: null },
    };

    const mirrorPayload = {
      input: normalizedInput,
      userId: 'user-1',
      sessionId: 'session-123',
      machineId: 'machine-1',
      clientRequestId: 'req-1',
      mode: 'code',
      userAgent: 'Kilo-Code/4.106.0',
      bodyBytes: 1234,
    };

    expect(MirrorPayloadSchema.parse(mirrorPayload)).toMatchObject({
      sessionId: 'session-123',
      userId: 'user-1',
    });
    expect(
      MirrorPayloadSchema.parse({
        ...mirrorPayload,
        routingPolicy: { deniedModelIds: ['openai/gpt-4o'] },
      })
    ).toMatchObject({
      routingPolicy: { deniedModelIds: ['openai/gpt-4o'] },
    });

    // One broken constraint per case: identity fields are null-or-nonempty,
    // never empty strings.
    expect(() => MirrorPayloadSchema.parse({ ...mirrorPayload, userId: '' })).toThrow();
    expect(() => MirrorPayloadSchema.parse({ ...mirrorPayload, sessionId: '' })).toThrow();
    expect(() => MirrorPayloadSchema.parse({ ...mirrorPayload, mode: '   ' })).toThrow();
    expect(() => MirrorPayloadSchema.parse({ ...mirrorPayload, bodyBytes: -1 })).toThrow();
    expect(() =>
      MirrorPayloadSchema.parse({ ...mirrorPayload, input: { apiKind: 'chat_completions' } })
    ).toThrow();

    expect(
      AutoRoutingDecisionResponseSchema.parse({
        cost: 0,
        decision: null,
        classifierResult: null,
      })
    ).toEqual({ cost: 0, decision: null, classifierResult: null });

    expect(
      AutoRoutingDecisionResponseSchema.parse({
        cost: 0,
        decision: null,
        classifierResult: {
          classification: {
            taskType: 'implementation',
            subtaskType: 'feature_development',
            contextComplexity: 'small',
            reasoningComplexity: 'low',
            riskLevel: 'low',
            executionMode: 'code_change',
            requiresTools: true,
            confidence: 0.8,
          },
          normalized: {
            apiKind: 'chat_completions',
            requestedModel: 'anthropic/claude-sonnet-4',
            systemPromptPrefix: 'You are Kilo Code.',
            userPromptPrefix: 'Add parser tests.',
            latestUserPromptPrefix: 'Focus on latency instead.',
            messageCount: 4,
            hasTools: true,
            stream: true,
            providerHints: { provider: null, providerOptions: null },
          },
        },
      })
    ).toMatchObject({
      classifierResult: {
        normalized: {
          latestUserPromptPrefix: 'Focus on latency instead.',
        },
      },
    });

    expect(
      AutoRoutingClassifierModelResponseSchema.parse({
        model: 'google/gemini-2.5-flash-lite',
        override: null,
        benchmarkWinner: 'google/gemini-2.5-flash-lite',
        defaultModel: 'google/gemini-2.5-flash-lite',
      })
    ).toMatchObject({ model: 'google/gemini-2.5-flash-lite' });

    expect(
      UpdateClassifierModelRequestSchema.parse({ model: ' google/gemini-2.5-flash-lite ' })
    ).toEqual({
      model: 'google/gemini-2.5-flash-lite',
    });

    expect(
      AutoRoutingClassifierAnalyticsResponseSchema.parse({
        period: '24h',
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
      })
    ).toMatchObject({ period: '24h' });
  });
});

describe('BenchmarkConfigSchema defaults', () => {
  it.each([
    ['efficient', '~deepseek/deepseek-flash-latest'],
    ['frontier', '~openai/gpt-sol-latest'],
  ] as const)('uses the %s preset only when the pool is omitted', (router, alias) => {
    const input = {
      router,
      classifierModels: ['classifier/model'],
      minAccuracy: 0.7,
      benchmarkUserId: null,
      updatedAt: null,
      updatedBy: null,
    };
    expect(BenchmarkConfigSchema.parse(input).deciderModels).toEqual([{ id: alias }]);
    expect(
      BenchmarkConfigSchema.parse({
        ...input,
        deciderModels: [{ id: 'vendor/explicit-selection' }],
      }).deciderModels
    ).toEqual([{ id: 'vendor/explicit-selection' }]);
    expect(BenchmarkConfigSchema.safeParse({ ...input, deciderModels: [] }).success).toBe(false);
  });

  it('defaults the editable policy fields from the shared declarations', () => {
    const result = BenchmarkConfigSchema.parse({
      classifierModels: ['model/a'],
      deciderModels: [{ id: 'model/b' }],
      minAccuracy: 0.8,
      benchmarkUserId: null,
      benchmarkOrgId: null,
      updatedAt: null,
      updatedBy: null,
    });
    expect(result.minAccuracy).toBe(0.8);
    expect(result.accuracyNoiseBand).toBe(POLICY_SETTING_VALUE_DEFAULTS.accuracyNoiseBand);
    expect(result.productionTokenProfile).toBeNull();
    expect(result.switchHorizonTurns).toBeNull();
  });

  it('strips the retired fixed policy settings from a config payload', () => {
    const result = BenchmarkConfigSchema.parse({
      classifierModels: ['model/a'],
      deciderModels: [{ id: 'model/b' }],
      minAccuracy: 0.8,
      benchmarkUserId: null,
      benchmarkOrgId: null,
      frontierMinAccuracyDelta: 0,
      switchCostFactor: 2,
      bestAccuracySwitchThreshold: 0.05,
      lowConfidenceThreshold: null,
      classifierRepetitions: 1,
      deciderRepetitions: 1,
      classifierMaxP95LatencyMs: 1000,
      updatedAt: null,
      updatedBy: null,
    });
    for (const key of [
      'frontierMinAccuracyDelta',
      'switchCostFactor',
      'bestAccuracySwitchThreshold',
      'lowConfidenceThreshold',
      'classifierRepetitions',
      'deciderRepetitions',
      'classifierMaxP95LatencyMs',
    ]) {
      expect(result).not.toHaveProperty(key);
    }
  });

  it('accepts the transitional admin config fields on the canonical policy values', () => {
    const canonical = {
      frontierMinAccuracyDelta: 0,
      switchCostFactor: 3,
      bestAccuracySwitchThreshold: 0.05,
      lowConfidenceThreshold: null,
      classifierRepetitions: 1,
      deciderRepetitions: 1,
      classifierMaxP95LatencyMs: null,
    };
    expect(BenchmarkConfigAdminLegacyFieldsSchema.parse(canonical)).toEqual(canonical);
    expect(
      BenchmarkConfigAdminLegacyFieldsSchema.safeParse({ ...canonical, classifierRepetitions: 7 })
        .success
    ).toBe(false);
  });

  it('accepts only an empty transitional summaries array on admin runs', () => {
    expect(BenchmarkRunAdminLegacyFieldsSchema.parse({ summaries: [] })).toEqual({ summaries: [] });
    expect(
      BenchmarkRunAdminLegacyFieldsSchema.safeParse({ summaries: [{ model: 'm' }] }).success
    ).toBe(false);
  });

  it('builds scheduler overrides from the shared scheduler key list', () => {
    const defaults = BenchmarkSchedulerOverridesSchema.parse({});
    expect(Object.keys(defaults).sort()).toEqual([...BENCHMARK_SCHEDULER_SETTING_KEYS].sort());
    for (const key of BENCHMARK_SCHEDULER_SETTING_KEYS) expect(defaults[key]).toBeNull();

    const limits = Object.fromEntries(
      BENCHMARK_SCHEDULER_SETTING_KEYS.map((key, index) => [key, index + 1])
    );
    expect(BenchmarkSchedulerOverridesSchema.parse(limits)).toEqual(limits);

    expect(BenchmarkSchedulerOverridesSchema.safeParse({ slots: 1, notASetting: 1 }).success).toBe(
      false
    );
    expect(BenchmarkSchedulerOverridesSchema.safeParse({ providerConcurrency: 48 }).success).toBe(
      false
    );
  });

  it('parses a scheduler config response that still carries the retired provider settings', () => {
    const setting = (effective: number) => ({
      effective,
      source: 'default' as const,
      override: null,
      fallback: effective,
    });
    const parsed = BenchmarkSchedulerConfigResponseSchema.parse({
      settings: {
        slots: setting(250),
        modelConcurrency: setting(12),
        providerConcurrency: setting(250),
        unknownProviderConcurrency: setting(250),
      },
      updatedAt: null,
      updatedBy: null,
    });
    expect(parsed.settings).toEqual({ slots: setting(250), modelConcurrency: setting(12) });
    expect(
      BenchmarkSchedulerConfigResponseSchema.safeParse({
        settings: { slots: setting(250) },
        updatedAt: null,
        updatedBy: null,
      }).success
    ).toBe(false);
  });

  it.each(['efficient', 'frontier'])(
    'strips retired auto decider fields for %s clients',
    router => {
      const result = BenchmarkConfigSchema.parse({
        router,
        classifierModels: ['model/a'],
        deciderModels: [{ id: 'model/b', variant: 'retired', reasoningEffort: 'high' }],
        manualDeciderModels: [{ id: 'model/c', reasoningEffort: 'high' }],
        autoDeciderModels: [{ id: 'model/b', reasoningEffort: null, avgAttemptCostUsd: 21.1 }],
        excludedAutoDeciderModels: ['model/d'],
        autoDeciderMinCostUsd: 30,
        autoDeciderMaxCostUsd: 20,
        minAccuracy: 0.7,
        benchmarkUserId: null,
        benchmarkOrgId: null,
        updatedAt: null,
        updatedBy: null,
      });

      expect(result.deciderModels).toEqual([{ id: 'model/b' }]);
      for (const field of [
        'manualDeciderModels',
        'autoDeciderModels',
        'excludedAutoDeciderModels',
        'autoDeciderMinCostUsd',
        'autoDeciderMaxCostUsd',
      ]) {
        expect(result).not.toHaveProperty(field);
      }
    }
  );

  it.each(['efficient', 'frontier'])(
    'strips the retired concurrency knobs from %s payloads',
    router => {
      const result = BenchmarkConfigSchema.parse({
        router,
        classifierModels: ['model/a'],
        deciderModels: [{ id: 'model/b' }],
        minAccuracy: 0.7,
        maxConcurrency: 100,
        userMaxConcurrency: 100,
        benchmarkUserId: null,
        benchmarkOrgId: null,
        updatedAt: null,
        updatedBy: null,
      });

      expect(result).not.toHaveProperty('maxConcurrency');
      expect(result).not.toHaveProperty('userMaxConcurrency');
    }
  );
});

describe('resolveBenchmarkIdentity', () => {
  it('uses worker defaults when benchmark identity overrides are null', () => {
    expect(resolveBenchmarkIdentity({ benchmarkUserId: null, benchmarkOrgId: null })).toEqual({
      benchmarkUserId: DEFAULT_BENCHMARK_USER_ID,
      benchmarkOrgId: DEFAULT_BENCHMARK_ORG_ID,
    });
  });

  it('preserves configured internal bot identity overrides', () => {
    expect(
      resolveBenchmarkIdentity({
        benchmarkUserId: 'bot-internal-override',
        benchmarkOrgId: 'override-org',
      })
    ).toEqual({
      benchmarkUserId: 'bot-internal-override',
      benchmarkOrgId: 'override-org',
    });
  });

  it.each([
    'bot-internal-',
    'bot-internal--bad',
    'bot-internal-Upper',
    'bot-internal-a_b',
    `bot-internal-${'a'.repeat(42)}`,
    'override-user',
    'bot-code-review-org-1',
    'xbot-internal-x',
  ])('rejects a %s override instead of falling back to the default user', benchmarkUserId => {
    expect(() => resolveBenchmarkIdentity({ benchmarkUserId, benchmarkOrgId: null })).toThrow(
      /is not an internal bot user/
    );
  });

  it.each(['bot-internal-a', 'bot-internal-a-b-', `bot-internal-${'a'.repeat(41)}`])(
    'accepts canonical internal bot id %s',
    benchmarkUserId => {
      expect(resolveBenchmarkIdentity({ benchmarkUserId, benchmarkOrgId: null })).toEqual({
        benchmarkUserId,
        benchmarkOrgId: DEFAULT_BENCHMARK_ORG_ID,
      });
    }
  );
});

describe('BenchmarkConfigSchema duplicate model ids', () => {
  const base = {
    minAccuracy: 0.8,
    benchmarkUserId: null,
    benchmarkOrgId: null,
    updatedAt: null,
    updatedBy: null,
  };

  it('rejects duplicate classifier model ids with a field-specific issue', () => {
    const result = BenchmarkConfigSchema.safeParse({
      ...base,
      classifierModels: ['model/a', 'model/a'],
      deciderModels: [{ id: 'model/b' }],
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      const issue = result.error.issues.find(i => i.path[0] === 'classifierModels');
      expect(issue?.path).toEqual(['classifierModels', 1]);
      expect(issue?.message).toContain('Duplicate model id');
    }
  });

  it('rejects duplicate decider model ids (trim-normalized)', () => {
    const result = BenchmarkConfigSchema.safeParse({
      ...base,
      classifierModels: ['model/a'],
      deciderModels: [{ id: 'model/b' }, { id: '  model/b  ' }],
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      const issue = result.error.issues.find(i => i.path[0] === 'deciderModels');
      expect(issue?.path).toEqual(['deciderModels', 1]);
    }
  });

  it('accepts distinct model ids', () => {
    const result = BenchmarkConfigSchema.safeParse({
      ...base,
      classifierModels: ['model/a', 'model/b'],
      deciderModels: [{ id: 'model/c' }, { id: 'model/d' }],
    });
    expect(result.success).toBe(true);
  });
});

describe('RoutingConstraintsSchema', () => {
  it('accepts a fully populated constraints object', () => {
    const result = RoutingConstraintsSchema.parse({
      requiredInputModalities: ['image', 'file'],
      promptTokensEstimate: 12345,
    });
    expect(result).toEqual({
      requiredInputModalities: ['image', 'file'],
      promptTokensEstimate: 12345,
    });
  });

  it('accepts an empty object (all fields optional)', () => {
    expect(RoutingConstraintsSchema.parse({})).toEqual({});
  });

  it('rejects non-positive promptTokensEstimate', () => {
    expect(() => RoutingConstraintsSchema.parse({ promptTokensEstimate: 0 })).toThrow();
    expect(() => RoutingConstraintsSchema.parse({ promptTokensEstimate: -1 })).toThrow();
    expect(() => RoutingConstraintsSchema.parse({ promptTokensEstimate: 1.5 })).toThrow();
  });

  it('rejects empty/whitespace modality strings', () => {
    expect(() =>
      RoutingConstraintsSchema.parse({ requiredInputModalities: ['image', ''] })
    ).toThrow();
    expect(() =>
      RoutingConstraintsSchema.parse({ requiredInputModalities: ['image', '   '] })
    ).toThrow();
  });
});

describe('buildRoutingConstraints', () => {
  it('omits constraints when modalities are empty/undefined and prompt tokens are absent/non-positive', () => {
    expect(buildRoutingConstraints({})).toBeUndefined();
    expect(
      buildRoutingConstraints({ requiredInputModalities: [], promptTokensEstimate: 0 })
    ).toBeUndefined();
    expect(buildRoutingConstraints({ promptTokensEstimate: -1 })).toBeUndefined();
  });

  it('includes only requiredInputModalities when only modalities are present', () => {
    expect(buildRoutingConstraints({ requiredInputModalities: ['image'] })).toEqual({
      requiredInputModalities: ['image'],
    });
  });

  it('includes only promptTokensEstimate when only positive prompt tokens are present', () => {
    expect(buildRoutingConstraints({ promptTokensEstimate: 42 })).toEqual({
      promptTokensEstimate: 42,
    });
    expect(
      buildRoutingConstraints({ requiredInputModalities: [], promptTokensEstimate: 42 })
    ).toEqual({
      promptTokensEstimate: 42,
    });
  });

  it('includes both fields when modalities and positive prompt tokens are present', () => {
    expect(
      buildRoutingConstraints({
        requiredInputModalities: ['image', 'file'],
        promptTokensEstimate: 12345,
      })
    ).toEqual({
      requiredInputModalities: ['image', 'file'],
      promptTokensEstimate: 12345,
    });
  });

  it('omits non-integer, non-finite, and non-positive prompt tokens', () => {
    expect(buildRoutingConstraints({ promptTokensEstimate: 1.5 })).toBeUndefined();
    expect(buildRoutingConstraints({ promptTokensEstimate: Infinity })).toBeUndefined();
    expect(buildRoutingConstraints({ promptTokensEstimate: Number.NaN })).toBeUndefined();
    expect(
      buildRoutingConstraints({ requiredInputModalities: ['image'], promptTokensEstimate: 1.5 })
    ).toEqual({ requiredInputModalities: ['image'] });
  });

  it('filters blank modality strings and omits the field when none remain', () => {
    expect(buildRoutingConstraints({ requiredInputModalities: ['', '   '] })).toBeUndefined();
    expect(buildRoutingConstraints({ requiredInputModalities: ['image', '', '  '] })).toEqual({
      requiredInputModalities: ['image'],
    });
  });

  it('produces constraints accepted by RoutingConstraintsSchema for odd inputs', () => {
    for (const input of [
      { promptTokensEstimate: 1.5 },
      { promptTokensEstimate: Infinity },
      { requiredInputModalities: ['image', ''] },
      { requiredInputModalities: ['   '], promptTokensEstimate: -2 },
    ]) {
      const constraints = buildRoutingConstraints(input);
      if (constraints !== undefined) {
        expect(RoutingConstraintsSchema.parse(constraints)).toEqual(constraints);
      }
    }
  });
});

describe('MirrorPayloadSchema with routing constraints', () => {
  const baseNormalized = {
    apiKind: 'chat_completions' as const,
    requestedModel: 'kilo-auto/free',
    systemPromptPrefix: 'You are Kilo Code.',
    userPromptPrefix: 'Add parser tests.',
    latestUserPromptPrefix: null,
    messageCount: 2,
    hasTools: false,
    stream: true,
    providerHints: { provider: null, providerOptions: null },
  };

  const basePayload = {
    input: baseNormalized,
    userId: 'user-1',
    sessionId: 'session-123',
    machineId: 'machine-1',
    clientRequestId: 'req-1',
    mode: 'code',
    userAgent: 'Kilo-Code/4.106.0',
    bodyBytes: 1234,
  };

  it('parses successfully without constraints (no behavior change)', () => {
    const parsed = MirrorPayloadSchema.parse(basePayload);
    expect(parsed.constraints).toBeUndefined();
  });

  it('parses successfully with constraints present', () => {
    const parsed = MirrorPayloadSchema.parse({
      ...basePayload,
      constraints: {
        requiredInputModalities: ['image'],
        promptTokensEstimate: 8000,
      },
    });
    expect(parsed.constraints).toEqual({
      requiredInputModalities: ['image'],
      promptTokensEstimate: 8000,
    });
  });

  it('strips unknown keys for backward compatibility with older workers', () => {
    const parsed = MirrorPayloadSchema.parse({
      ...basePayload,
      futureFlag: true,
      nestedFuture: { a: 1 },
    });
    expect((parsed as Record<string, unknown>).futureFlag).toBeUndefined();
    expect((parsed as Record<string, unknown>).nestedFuture).toBeUndefined();
  });

  it('accepts a payload whose promptTokensEstimate equals the estimator output', () => {
    // Realistic multi-message body mixing text, a remote image URL, and a
    // large base64 image — the estimator must exclude both image payloads
    // and produce a positive integer that satisfies the schema.
    const body = {
      model: 'gpt-4o',
      messages: [
        { role: 'system', content: 'You are Kilo Code.' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'What do you see in this image?' },
            {
              type: 'image_url',
              image_url: { url: 'https://example.com/' + 'x'.repeat(500) + '.png' },
            },
            {
              type: 'image_url',
              image_url: { url: 'data:image/png;base64,' + 'A'.repeat(20_000) },
            },
          ],
        },
        {
          role: 'assistant',
          tool_calls: [
            {
              id: 'call-1',
              type: 'function',
              function: { name: 'read_file', arguments: JSON.stringify({ path: '/tmp/a.ts' }) },
            },
          ],
        },
        {
          role: 'tool',
          content: JSON.stringify({ result: 'file contents ' + 'y'.repeat(800) }),
        },
      ],
      max_tokens: 2000,
    };

    const estimate = estimateRoutingTokens(body);
    expect(Number.isInteger(estimate)).toBe(true);
    expect(estimate).toBeGreaterThanOrEqual(1);

    // The mirror payload's constraints must accept this estimate verbatim.
    const constraints: RoutingConstraints = {
      requiredInputModalities: detectRequiredInputModalities(body),
      promptTokensEstimate: estimate,
    };

    const parsed = MirrorPayloadSchema.parse({
      ...basePayload,
      constraints,
    });

    expect(parsed.constraints?.promptTokensEstimate).toBe(estimate);
    expect(parsed.constraints?.requiredInputModalities).toEqual(['image']);
  });
});

describe('custom router alias targets', () => {
  const ALIAS = '~anthropic/latest';
  const pool = {
    entries: [
      { kind: 'gateway' as const, model: ALIAS },
      { kind: 'gateway' as const, model: 'openai/gpt-5' },
      {
        kind: 'client' as const,
        provider: 'ollama',
        model: 'qwen3:32b',
        variants: [],
        capabilities: {
          contextLength: 32_000,
          inputModalities: ['text'],
          toolCall: true,
          reasoning: false,
        },
        pricing: null,
      },
    ],
  };

  it('accepts a concrete target for a pool alias', () => {
    expect(
      CustomRouterAliasTargetsSchema.parse({ [ALIAS]: 'anthropic/claude-sonnet-4.6' })
    ).toEqual({ [ALIAS]: 'anthropic/claude-sonnet-4.6' });
    expect(() =>
      CustomRouterAliasTargetsSchema.parse({ 'openai/gpt-5': 'openai/gpt-5.2' })
    ).toThrow(/keyed by a ~ alias/);
  });

  it('refuses an alias, a virtual model, or a client candidate as a target', () => {
    for (const target of ['~openai/latest', 'kilo-auto/efficient']) {
      expect(() => CustomRouterAliasTargetsSchema.parse({ [ALIAS]: target })).toThrow(
        /must name a concrete model/
      );
    }
    // A client candidate is not a gateway model id at all, so the key schema rejects it first.
    expect(() =>
      CustomRouterAliasTargetsSchema.parse({ [ALIAS]: 'client:ollama/qwen3:32b' })
    ).toThrow(/must not start with client:/);
  });

  it('bounds the map by the pool entry cap', () => {
    const oversized = Object.fromEntries(
      Array.from({ length: MAX_CUSTOM_ROUTER_ENTRIES + 1 }, (_unused, index) => [
        `~vendor/model-${index}`,
        'openai/gpt-5',
      ])
    );
    expect(() => CustomRouterAliasTargetsSchema.parse(oversized)).toThrow(/at most 20/);
  });

  it('keeps only the pool own concrete alias targets', () => {
    const aliasTargets = poolAliasTargets(
      { entries: pool.entries },
      new Map([
        [ALIAS, 'anthropic/claude-sonnet-4.6'],
        // Not an entry of this pool.
        ['~openai/latest', 'openai/gpt-5.2'],
        // An entry, but not an alias, so it stores no target.
        ['openai/gpt-5', 'openai/gpt-5.2'],
        // Another alias or a virtual model, so the dispatch is unproven.
        ['~kilo/latest', 'kilo-auto/efficient'],
      ])
    );
    expect([...aliasTargets]).toEqual([[ALIAS, 'anthropic/claude-sonnet-4.6']]);
  });

  it('parses the optional mirror field and still accepts a payload without it', () => {
    const base = {
      input: {
        apiKind: 'chat_completions' as const,
        requestedModel: 'kilo-auto/custom/mine',
        systemPromptPrefix: '',
        userPromptPrefix: 'Add a flag.',
        latestUserPromptPrefix: null,
        messageCount: 1,
        hasTools: false,
        stream: true,
        providerHints: { provider: null, providerOptions: null },
      },
      userId: 'user-1',
      organizationId: null,
      sessionId: 'session-1',
      machineId: null,
      clientRequestId: null,
      mode: null,
      userAgent: null,
      bodyBytes: 100,
      customRouter: { scope: 'user' as const, slug: 'mine' },
    };
    expect(MirrorPayloadSchema.parse(base).customRouterAliasTargets).toBeUndefined();
    expect(
      MirrorPayloadSchema.parse({
        ...base,
        customRouterAliasTargets: { [ALIAS]: 'anthropic/claude-sonnet-4.6' },
      }).customRouterAliasTargets
    ).toEqual({ [ALIAS]: 'anthropic/claude-sonnet-4.6' });
  });
});

describe('BenchmarkModelSummarySchema variant field', () => {
  const baseSummary = {
    model: 'provider/model',
    routeKey: '*' as const,
    accuracy: 0.9,
    avgCostUsd: 0.001,
    avgLatencyMs: 100,
    p50LatencyMs: 90,
    p95LatencyMs: 120,
    cases: 10,
    errors: 0,
  };

  it('parses legacy summaries without variant', () => {
    const parsed = BenchmarkModelSummarySchema.parse(baseSummary);
    expect(parsed.variant).toBeUndefined();
  });

  it('parses optional nullable variant', () => {
    expect(BenchmarkModelSummarySchema.parse({ ...baseSummary, variant: 'xhigh' }).variant).toBe(
      'xhigh'
    );
    expect(BenchmarkModelSummarySchema.parse({ ...baseSummary, variant: null }).variant).toBeNull();
  });
});

describe('BenchmarkDeciderModelSchema variant compatibility', () => {
  it('parses legacy effort-only models', () => {
    const parsed = BenchmarkDeciderModelSchema.parse({ id: 'm', reasoningEffort: 'high' });
    expect(parsed).toMatchObject({ id: 'm', reasoningEffort: 'high' });
    expect(parsed.variant).toBeUndefined();
  });

  it('parses variant-only models', () => {
    const parsed = BenchmarkDeciderModelSchema.parse({ id: 'm', variant: 'xhigh' });
    expect(parsed).toMatchObject({ id: 'm', variant: 'xhigh', reasoningEffort: null });
  });

  it('rejects both non-null variant and reasoningEffort', () => {
    expect(
      BenchmarkDeciderModelSchema.safeParse({
        id: 'm',
        variant: 'xhigh',
        reasoningEffort: 'high',
      }).success
    ).toBe(false);
  });

  it('allows both null/absent (default effort null)', () => {
    expect(BenchmarkDeciderModelSchema.parse({ id: 'm' })).toMatchObject({
      id: 'm',
      reasoningEffort: null,
    });
  });
});

describe('AutoRoutingDecisionSchema variant compatibility', () => {
  const baseBenchmark = {
    model: 'provider/model',
    taskType: 'implementation' as const,
    subtaskType: 'feature_development' as const,
    source: 'benchmark' as const,
    tableVersion: 'v1',
    sticky: false,
  };

  it('parses a legacy decision with reasoningEffort only', () => {
    const parsed = AutoRoutingDecisionSchema.parse({
      ...baseBenchmark,
      reasoningEffort: 'high',
    });
    expect(parsed).toMatchObject({ reasoningEffort: 'high' });
    expect('variant' in parsed ? parsed.variant : undefined).toBeUndefined();
  });

  it('parses a decision with variant only', () => {
    const parsed = AutoRoutingDecisionSchema.parse({
      ...baseBenchmark,
      variant: 'xhigh',
    });
    expect(parsed).toMatchObject({ variant: 'xhigh' });
  });

  it('rejects a decision with both non-null variant and reasoningEffort', () => {
    expect(
      AutoRoutingDecisionSchema.safeParse({
        ...baseBenchmark,
        variant: 'xhigh',
        reasoningEffort: 'high',
      }).success
    ).toBe(false);
  });

  it('allows null classification and table fields only on a fallback decision', () => {
    const unclassified = {
      ...baseBenchmark,
      taskType: null,
      subtaskType: null,
      tableVersion: null,
    };
    expect(AutoRoutingDecisionSchema.safeParse({ ...unclassified, fallback: true }).success).toBe(
      true
    );
    expect(AutoRoutingDecisionSchema.safeParse(unclassified).success).toBe(false);
    expect(AutoRoutingDecisionSchema.safeParse({ ...unclassified, fallback: false }).success).toBe(
      false
    );
  });

  it('reports each omitted field at its own path', () => {
    const missingTableVersion = AutoRoutingDecisionSchema.safeParse({
      ...baseBenchmark,
      tableVersion: null,
    });
    expect(missingTableVersion.error?.issues.map(issue => issue.path)).toEqual([['tableVersion']]);

    const missingSubtaskType = AutoRoutingDecisionSchema.safeParse({
      ...baseBenchmark,
      subtaskType: null,
    });
    expect(missingSubtaskType.error?.issues.map(issue => issue.path)).toEqual([['subtaskType']]);

    const allMissing = AutoRoutingDecisionSchema.safeParse({
      ...baseBenchmark,
      taskType: null,
      subtaskType: null,
      tableVersion: null,
    });
    expect(allMissing.error?.issues.map(issue => issue.path)).toEqual([
      ['taskType'],
      ['subtaskType'],
      ['tableVersion'],
    ]);
  });
});

describe('benchmark profile request entry bounds', () => {
  const eleven = Array.from({ length: 11 }, (_, i) => ({
    model: `model/${i}`,
  }));

  it('bounds RegisterBenchmarkProfilesRequestSchema entries at 10', () => {
    expect(
      RegisterBenchmarkProfilesRequestSchema.safeParse({
        ownerType: 'user',
        ownerId: 'u1',
        entries: eleven,
      }).success
    ).toBe(false);
    expect(
      RegisterBenchmarkProfilesRequestSchema.safeParse({
        ownerType: 'user',
        ownerId: 'u1',
        entries: eleven.slice(0, 10),
      }).success
    ).toBe(true);
  });

  it('accepts optional retryEntries that are a subset of entries', () => {
    const entries = [{ model: 'a/b' }, { model: 'c/d' }];
    expect(
      RegisterBenchmarkProfilesRequestSchema.safeParse({
        ownerType: 'user',
        ownerId: 'u1',
        entries,
      }).success
    ).toBe(true);
    expect(
      RegisterBenchmarkProfilesRequestSchema.safeParse({
        ownerType: 'user',
        ownerId: 'u1',
        entries,
        retryEntries: [{ model: 'a/b' }],
      }).success
    ).toBe(true);
  });

  it('rejects retryEntries that are not in entries', () => {
    const result = RegisterBenchmarkProfilesRequestSchema.safeParse({
      ownerType: 'org',
      ownerId: 'o1',
      entries: [{ model: 'a/b' }],
      retryEntries: [{ model: 'other/model' }],
    });
    expect(result.success).toBe(false);
  });
});

describe('benchmark subscription request contracts', () => {
  const entries = [{ model: 'provider/model' }];

  it.each(['user', 'org'])('accepts %s subscription replacement and null removal', ownerType => {
    expect(
      SyncBenchmarkSubscriptionsRequestSchema.parse({ ownerType, ownerId: 'owner-1', entries })
    ).toEqual({ ownerType, ownerId: 'owner-1', entries });
    expect(
      SyncBenchmarkSubscriptionsRequestSchema.parse({
        ownerType,
        ownerId: 'owner-1',
        entries: null,
      })
    ).toEqual({ ownerType, ownerId: 'owner-1', entries: null });
  });

  it('preserves explicit compensation without enabling it for ordinary replacement', () => {
    const request = { ownerType: 'user', ownerId: 'owner-1', entries };
    expect(SyncBenchmarkSubscriptionsRequestSchema.parse(request)).not.toHaveProperty(
      'restorePrevious'
    );
    expect(
      SyncBenchmarkSubscriptionsRequestSchema.parse({ ...request, restorePrevious: true })
    ).toEqual({ ...request, restorePrevious: true });
    expect(
      SyncBenchmarkSubscriptionsRequestSchema.safeParse({ ...request, restorePrevious: 'true' })
        .success
    ).toBe(false);
  });

  it.each([
    { ownerType: 'user' },
    { ownerId: 'owner-1' },
    { ownerType: 'team', ownerId: 'owner-1' },
    { ownerType: 'user', ownerId: '   ' },
  ])('rejects invalid subscription owner identity %j', owner => {
    expect(
      SyncBenchmarkSubscriptionsRequestSchema.safeParse({ ...owner, entries: null }).success
    ).toBe(false);
  });

  it('requires an explicit replacement or removal', () => {
    expect(
      SyncBenchmarkSubscriptionsRequestSchema.safeParse({
        ownerType: 'user',
        ownerId: 'owner-1',
      }).success
    ).toBe(false);
    expect(
      SyncBenchmarkSubscriptionsRequestSchema.safeParse({
        ownerType: 'user',
        ownerId: 'owner-1',
        entries: [],
      }).success
    ).toBe(false);
  });
});

describe('RefreshBenchmarkProfilesRequestSchema duplicate pairs', () => {
  const request = (entries: { model: string; variant: string | null }[]) => ({
    mode: 'refresh' as const,
    entries,
  });

  it('rejects a repeated model and variant at the repeated index', () => {
    const result = RefreshBenchmarkProfilesRequestSchema.safeParse(
      request([
        { model: 'model/a', variant: 'xhigh' },
        { model: 'model/a', variant: 'xhigh' },
      ])
    );
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toContainEqual(
        expect.objectContaining({ path: ['entries', 1], message: 'Duplicate benchmark pair.' })
      );
    }
  });

  it('keeps one model with distinct variants and distinct models apart', () => {
    expect(
      RefreshBenchmarkProfilesRequestSchema.safeParse(
        request([
          { model: 'model/a', variant: null },
          { model: 'model/a', variant: 'xhigh' },
          { model: 'model/b', variant: null },
        ])
      ).success
    ).toBe(true);
  });

  it.each([
    '~openai/latest',
    'kilo-auto/efficient',
    'KILO-AUTO/balanced',
    'kilo-auto/custom/mine',
    'client:ollama/qwen3:32b',
  ])('rejects non-concrete model id %s', model => {
    const result = RefreshBenchmarkProfilesRequestSchema.safeParse(
      request([{ model, variant: null }])
    );
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toContainEqual(
        expect.objectContaining({
          path: ['entries', 0],
          message: 'Refresh requires concrete model IDs.',
        })
      );
    }
  });
});

describe('admin run cost contracts', () => {
  const run = {
    id: 'run-1',
    router: 'efficient' as const,
    kind: 'decider' as const,
    purpose: 'platform' as const,
    status: 'completed' as const,
    startedAt: '2026-11-01T00:00:00.000Z',
    completedAt: '2026-11-01T01:00:00.000Z',
    error: null,
  };

  it('keeps a run whose cases reported no cost null, not zero', () => {
    const parsed = BenchmarkRunsResponseSchema.parse({
      runs: [{ ...run, totals: { totalCostUsd: null, measuredCases: 12, erroredCases: 0 } }],
    });
    expect(parsed.runs[0].totals).toEqual({
      totalCostUsd: null,
      measuredCases: 12,
      erroredCases: 0,
    });
  });

  it('parses a list from a worker that predates the totals and models fields', () => {
    const parsed = BenchmarkRunsResponseSchema.parse({ runs: [run] });
    expect(parsed.runs[0].totals).toBeUndefined();
    expect(parsed.runs[0].models).toBeUndefined();
  });

  it('rejects a negative measured case count', () => {
    const result = BenchmarkRunsResponseSchema.safeParse({
      runs: [{ ...run, totals: { totalCostUsd: 0.1, measuredCases: -1, erroredCases: 0 } }],
    });
    expect(result.success).toBe(false);
  });

  it('parses per-pair totals and accepts a route summary response without them', () => {
    const totals = {
      model: 'vendor/alpha',
      variant: 'high',
      accuracy: 0.9,
      routeAccuracy: null,
      costPerCaseUsd: 0.002,
      totalCostUsd: 0.4,
      cases: 200,
      errors: 2,
      timeouts: 0,
    };
    expect(BenchmarkModelTotalsSchema.parse(totals)).toEqual({ ...totals, uncostedCases: 0 });
    expect(
      BenchmarkModelTotalsSchema.parse({ ...totals, costPerCaseUsd: null }).costPerCaseUsd
    ).toBeNull();

    expect(
      BenchmarkRunSummariesResponseSchema.parse({
        summaries: [],
        modelTotals: [totals],
      }).modelTotals
    ).toEqual([{ ...totals, uncostedCases: 0 }]);
    // A worker that predates the field still parses; every case is assumed
    // priced, which is what its own mean already asserted.
    expect(
      BenchmarkModelTotalsSchema.parse({ ...totals, uncostedCases: undefined }).uncostedCases
    ).toBe(0);
    // An older worker serves route rows only.
    expect(
      BenchmarkRunSummariesResponseSchema.parse({ summaries: [] }).modelTotals
    ).toBeUndefined();
  });
});

describe('AutoRoutingDecisionSchema routing record compatibility', () => {
  const decision = {
    model: 'anthropic/claude-haiku-4',
    taskType: 'implementation',
    subtaskType: 'feature_development',
    source: 'benchmark',
    tableVersion: 'v1',
    sticky: false,
  };
  const routing = {
    labelSource: 'sticky',
    switched: false,
    mode: {
      configured: 'cheapest',
      source: 'org',
      effective: 'best_accuracy',
      override: 'low_confidence',
    },
    freshPick: { model: 'anthropic/claude-haiku-4', variant: null },
    candidates: [
      {
        model: 'anthropic/claude-haiku-4',
        variant: null,
        accuracy: 0.9,
        avgCostUsd: 0.002,
        estimatedRequestCostUsd: 0.0004,
      },
    ],
    candidateCount: 3,
  };

  it('is dropped by a consumer schema that predates the record', () => {
    // A consumer schema without `routing`, in the same non-strict object mode.
    const priorSchema = z.object({
      model: z.string().min(1),
      taskType: ClassifierTaskTypeSchema.nullable(),
      subtaskType: ClassifierSubtaskTypeSchema.nullable(),
      source: z.literal('benchmark'),
      tableVersion: z.string().nullable(),
      variant: z.string().min(1).optional(),
      reasoningEffort: z.string().nullable().optional(),
      sticky: z.boolean().default(false),
      switchReason: z.enum(['threshold', 'cost', 'capability']).nullable().optional(),
      fallback: z.boolean().optional(),
    });
    expect(priorSchema.parse({ ...decision, routing })).toEqual(decision);
  });

  it('round trips a record and parses a decision without one', () => {
    expect(AutoRoutingDecisionSchema.parse({ ...decision, routing }).routing).toEqual(routing);
    expect(AutoRoutingDecisionSchema.parse(decision)).not.toHaveProperty('routing');
  });

  it('allows only current switch reasons in producer responses', () => {
    const response = { cost: 0, classifierResult: null };
    expect(
      AutoRoutingDecisionResponseSchema.safeParse({
        ...response,
        decision: { ...decision, routing, switchReason: 'cost' },
      }).success
    ).toBe(true);
    expect(
      AutoRoutingDecisionResponseSchema.safeParse({
        ...response,
        decision: { ...decision, routing, switchReason: 'future_reason' },
      }).success
    ).toBe(false);
  });
});

describe('resolveVariantIdentity', () => {
  it('prefers a non-null variant over legacy reasoningEffort', () => {
    expect(resolveVariantIdentity({ variant: 'xhigh', reasoningEffort: 'high' })).toBe('xhigh');
  });

  it('falls back to legacy reasoningEffort when variant is nullish', () => {
    expect(resolveVariantIdentity({ variant: null, reasoningEffort: 'high' })).toBe('high');
    expect(resolveVariantIdentity({ variant: undefined, reasoningEffort: 'medium' })).toBe(
      'medium'
    );
    expect(resolveVariantIdentity({ reasoningEffort: 'low' })).toBe('low');
  });

  it('resolves to null when neither identity is set', () => {
    expect(resolveVariantIdentity({ variant: null })).toBeNull();
    expect(resolveVariantIdentity({ variant: undefined, reasoningEffort: null })).toBeNull();
    expect(resolveVariantIdentity({})).toBeNull();
  });
});

describe('benchmark consolidation helpers', () => {
  it('orders by accuracy, then lowest known cost, then pair name', () => {
    const pairs = [
      { model: 'b', cost: null, accuracy: 0.9 },
      { model: 'a', cost: 0.02, accuracy: 0.9 },
      { model: 'c', cost: 0.01, accuracy: 0.9 },
      { model: 'd', cost: null, accuracy: 0.95 },
    ].map(({ model, cost, accuracy }) =>
      buildBenchmarkModelTotals({
        model,
        scoreSum: accuracy,
        cases: 1,
        costSum: cost,
        costedCases: cost === null ? 0 : 1,
        errors: 0,
        timeouts: 0,
      })
    );
    expect([...pairs].sort(compareBenchmarkModelTotals).map(pair => pair.model)).toEqual([
      'd',
      'c',
      'a',
      'b',
    ]);
  });

  it('rounds totals and keeps unknown costs null while preserving a known zero', () => {
    const free = buildBenchmarkModelTotals({
      model: 'model',
      scoreSum: 0.123456,
      cases: 3,
      routeHits: 2,
      routeGraded: 3,
      costSum: 0,
      costedCases: 2,
      errors: 0,
      timeouts: 0,
    });
    expect(free).toMatchObject({
      accuracy: 0.0412,
      routeAccuracy: 0.6667,
      costPerCaseUsd: 0,
      totalCostUsd: 0,
      uncostedCases: 1,
    });
    const unknown = buildBenchmarkModelTotals({
      model: 'model',
      scoreSum: 1,
      cases: 2,
      costSum: null,
      costedCases: 1,
      errors: 0,
      timeouts: 0,
    });
    expect(unknown.costPerCaseUsd).toBeNull();
    expect(unknown.totalCostUsd).toBeNull();
    expect(unknown.uncostedCases).toBe(2);
    const uncosted = buildBenchmarkModelTotals({
      model: 'model',
      scoreSum: 1,
      cases: 2,
      costSum: 0,
      costedCases: 0,
      errors: 0,
      timeouts: 0,
    });
    expect(uncosted.costPerCaseUsd).toBeNull();
    expect(uncosted.totalCostUsd).toBeNull();
    expect(uncosted.uncostedCases).toBe(2);
  });

  it('returns [null] for the default effort and keys for configured efforts', () => {
    expect(benchmarkEffortsForVariantKeys([])).toEqual([null]);
    expect(benchmarkEffortsForVariantKeys(['low', 'high'])).toEqual(['low', 'high']);
  });

  it('rejects malformed, blank, dangling, and alias-to-alias catalog targets', () => {
    const models = new Map(
      [
        { id: '~alias/valid', alias_target: 'vendor/model' },
        { id: '~alias/blank', alias_target: '   ' },
        { id: '~alias/object', alias_target: { id: 'vendor/model' } },
        { id: '~alias/dangling', alias_target: 'vendor/missing' },
        { id: '~alias/chain', alias_target: '~alias/valid' },
        { id: 'vendor/model' },
      ].map(model => [model.id, model] as const)
    );
    expect(resolveConcreteCatalogModel('~alias/valid', models)?.id).toBe('vendor/model');
    expect(resolveConcreteCatalogModel('vendor/model', models)?.id).toBe('vendor/model');
    expect(resolveConcreteCatalogModel('~alias/blank', models)).toBeUndefined();
    expect(resolveConcreteCatalogModel('~alias/object', models)).toBeUndefined();
    expect(resolveConcreteCatalogModel('~alias/dangling', models)).toBeUndefined();
    expect(resolveConcreteCatalogModel('~alias/chain', models)).toBeUndefined();
  });
});
