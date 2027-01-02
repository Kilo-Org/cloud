import { describe, expect, it } from 'vitest';
import {
  AUTO_DECISION_HEADER,
  AUTO_DECISION_TTL_MS,
  CUSTOM_ROUTER_ERROR_HTTP_STATUS,
  ClientCustomRouterEntrySchema,
  ClientEvalPlanResponseSchema,
  ClientEvalResultResponseSchema,
  CustomRouterBenchmarkContextSchema,
  CustomRouterStatusBatchRequestSchema,
  CustomRouterStatusBatchResponseSchema,
  CustomRouterStatusRequestSchema,
  CustomRouterStatusResponseSchema,
  InternalClientEvalResultRequestSchema,
  CreateCustomRouterRequestSchema,
  CustomRouterDecideRequestSchema,
  CustomRouterDecideResponseSchema,
  CustomRouterDefinitionSchema,
  CustomRouterEntriesSchema,
  CustomRouterErrorCodeSchema,
  CustomRouterErrorResponseSchema,
  CustomRouterPoolPinsRequestSchema,
  CustomRouterPoolPinsSkippedReasonSchema,
  CustomRouterServingPinSchema,
  CustomRouterSummarySchema,
  GatewayCustomRouterEntrySchema,
  MAX_CLIENT_CONTEXT_LENGTH,
  MAX_CLIENT_INPUT_MODALITIES,
  MAX_CLIENT_INPUT_MODALITY_LENGTH,
  MAX_CLIENT_PRICE_PER_MTOK_USD,
  MAX_CUSTOM_ROUTER_STATUS_BATCH_SIZE,
  MAX_CLIENT_VARIANTS,
  MAX_CLIENT_VARIANT_LENGTH,
  MAX_CUSTOM_ROUTER_ENTRY_KEY_LENGTH,
  MAX_CUSTOM_ROUTER_MODEL_ID_LENGTH,
  MAX_CUSTOM_ROUTER_PROVIDER_ID_LENGTH,
  MAX_DECIDE_METADATA_LENGTH,
  MeasuredAsModelIdSchema,
  RegisterClientEntryRequestSchema,
  UpdateCustomRouterRequestSchema,
  customRouterAvailabilityWithRequest,
  customRouterCandidateModel,
  customRouterClientEntriesPath,
  customRouterBenchmarkContext,
  customRouterEntryDispatch,
  customRouterEntryKey,
  isCustomRouterPoolPinsSkippedReasonAdoption,
  customRouterModelId,
  customRouterPath,
  parseCustomRouterCandidateModel,
  parseCustomRouterModelId,
  requiresClientEval,
  signAutoDecision,
  toCustomRouterEntryRef,
  verifyAutoDecision,
  type AutoDecisionPayload,
  type ClientCustomRouterEntry,
  type CustomRouterEntry,
} from './custom-router';

const clientEntry: ClientCustomRouterEntry = {
  kind: 'client',
  provider: 'ollama',
  model: 'qwen3:32b',
  variants: [],
  capabilities: {
    contextLength: 32_768,
    inputModalities: ['text'],
    toolCall: true,
    reasoning: false,
  },
  pricing: null,
};

const gatewayEntry: CustomRouterEntry = { kind: 'gateway', model: 'anthropic/claude-sonnet-4' };

const DECISION_SECRET = 'test-decision-secret';

const decisionPayload: AutoDecisionPayload = {
  userId: 'oauth/user-1',
  organizationId: null,
  routerModelId: 'kilo-auto/custom/org/my-router',
  model: 'anthropic/claude-sonnet-4',
  variant: 'high',
  expiresAt: 2_000,
};

describe('custom router model IDs', () => {
  it('round trips personal and organization slugs', () => {
    expect(customRouterModelId('user', 'my-router')).toBe('kilo-auto/custom/my-router');
    expect(customRouterModelId('org', 'my-router')).toBe('kilo-auto/custom/org/my-router');
    expect(parseCustomRouterModelId('kilo-auto/custom/my-router')).toEqual({
      scope: 'user',
      slug: 'my-router',
    });
    expect(parseCustomRouterModelId('kilo-auto/custom/org/my-router')).toEqual({
      scope: 'org',
      slug: 'my-router',
    });
  });

  it('rejects the reserved personal slug and malformed model IDs', () => {
    expect(parseCustomRouterModelId('kilo-auto/custom/org')).toBeNull();
    expect(parseCustomRouterModelId('kilo-auto/custom/My-Router')).toBeNull();
    expect(parseCustomRouterModelId('kilo-auto/custom/-leading')).toBeNull();
    expect(parseCustomRouterModelId('kilo-auto/custom/')).toBeNull();
    expect(parseCustomRouterModelId('kilo-auto/efficient')).toBeNull();
    expect(parseCustomRouterModelId('openai/gpt-5')).toBeNull();
    expect(parseCustomRouterModelId(`kilo-auto/custom/${'a'.repeat(41)}`)).toBeNull();
    expect(parseCustomRouterModelId('kilo-auto/custom/org')).toBeNull();
    expect(parseCustomRouterModelId('kilo-auto/custom/org/')).toBeNull();
  });
});

describe('MeasuredAsModelIdSchema', () => {
  it('accepts a concrete platform model and refuses the reserved auto namespace', () => {
    expect(MeasuredAsModelIdSchema.safeParse('anthropic/claude-sonnet-4').success).toBe(true);
    expect(MeasuredAsModelIdSchema.safeParse(' KILO-AUTO/balanced ').success).toBe(false);
    expect(MeasuredAsModelIdSchema.safeParse('kilo-auto/custom/mine').success).toBe(false);
    expect(MeasuredAsModelIdSchema.safeParse('client:ollama/qwen3:32b').success).toBe(false);
  });
});

describe('custom router entry keys', () => {
  it('keys gateway and client entries and converts them to candidate models', () => {
    expect(customRouterEntryKey(gatewayEntry)).toBe('gateway:anthropic/claude-sonnet-4');
    expect(customRouterEntryKey(clientEntry)).toBe('client:ollama/qwen3:32b');
    expect(customRouterCandidateModel(clientEntry)).toBe('client:ollama/qwen3:32b');
    expect(customRouterCandidateModel(gatewayEntry)).toBe('anthropic/claude-sonnet-4');
  });

  it('parses candidate models back into entry refs', () => {
    expect(parseCustomRouterCandidateModel('client:ollama/qwen3:32b')).toEqual({
      kind: 'client',
      provider: 'ollama',
      model: 'qwen3:32b',
    });
    expect(parseCustomRouterCandidateModel('client:openrouter/vendor/model:free')).toEqual({
      kind: 'client',
      provider: 'openrouter',
      model: 'vendor/model:free',
    });
    expect(parseCustomRouterCandidateModel('anthropic/claude-sonnet-4')).toEqual(gatewayEntry);
    expect(parseCustomRouterCandidateModel('client:ollama')).toBeNull();
    expect(parseCustomRouterCandidateModel('client:/model')).toBeNull();
    expect(parseCustomRouterCandidateModel('client:ollama/')).toBeNull();
    expect(parseCustomRouterCandidateModel('')).toBeNull();
  });

  it('keeps the candidate namespace injective by reserving the client prefix', () => {
    expect(
      GatewayCustomRouterEntrySchema.safeParse({ kind: 'gateway', model: 'client:ollama/qwen3' })
        .success
    ).toBe(false);
    expect(parseCustomRouterCandidateModel('client:ollama/qwen3')).toEqual({
      kind: 'client',
      provider: 'ollama',
      model: 'qwen3',
    });
    expect(customRouterCandidateModel(gatewayEntry)).toBe('anthropic/claude-sonnet-4');
  });

  it('strips client fields when building an entry ref', () => {
    expect(toCustomRouterEntryRef(clientEntry)).toEqual({
      kind: 'client',
      provider: 'ollama',
      model: 'qwen3:32b',
    });
  });
});

describe('custom router entries', () => {
  it('rejects duplicate keys, over-long pools, and client providers with a slash', () => {
    const duplicate = CustomRouterEntriesSchema.safeParse([gatewayEntry, gatewayEntry]);

    expect(duplicate.success).toBe(false);
    if (!duplicate.success) {
      expect(duplicate.error.issues).toContainEqual(
        expect.objectContaining({
          path: [1],
          message: 'Duplicate entry gateway:anthropic/claude-sonnet-4',
        })
      );
    }
    expect(
      CustomRouterEntriesSchema.safeParse(
        Array.from({ length: 21 }, (_, index) => ({ kind: 'gateway', model: `model-${index}` }))
      ).success
    ).toBe(false);
    expect(CustomRouterEntriesSchema.safeParse([]).success).toBe(false);
    expect(
      ClientCustomRouterEntrySchema.safeParse({ ...clientEntry, provider: 'local/server' }).success
    ).toBe(false);
    expect(
      ClientCustomRouterEntrySchema.safeParse({ ...clientEntry, variants: ['x', 'x'] }).success
    ).toBe(false);
    expect(CustomRouterEntriesSchema.safeParse([gatewayEntry, clientEntry]).success).toBe(true);
  });
});

describe('custom router entry budget', () => {
  const atModelLimit = 'a'.repeat(MAX_CUSTOM_ROUTER_MODEL_ID_LENGTH);
  const client = (overrides: Record<string, unknown> = {}) => ({ ...clientEntry, ...overrides });
  const registration = (overrides: Record<string, unknown> = {}) =>
    RegisterClientEntryRequestSchema.safeParse({ entry: client(overrides) });

  it('accepts a maximal realistic client entry and refuses one unit past each bound', () => {
    expect(
      registration({
        provider: 'p'.repeat(MAX_CUSTOM_ROUTER_PROVIDER_ID_LENGTH),
        model: atModelLimit,
        variants: ['v'.repeat(MAX_CLIENT_VARIANT_LENGTH)],
        capabilities: {
          contextLength: MAX_CLIENT_CONTEXT_LENGTH,
          inputModalities: ['m'.repeat(MAX_CLIENT_INPUT_MODALITY_LENGTH)],
          toolCall: true,
          reasoning: true,
        },
        pricing: {
          inputPerMTokUsd: MAX_CLIENT_PRICE_PER_MTOK_USD,
          outputPerMTokUsd: MAX_CLIENT_PRICE_PER_MTOK_USD,
          cacheReadPerMTokUsd: MAX_CLIENT_PRICE_PER_MTOK_USD,
        },
      }).success
    ).toBe(true);

    expect(registration({ model: `${atModelLimit}a` }).success).toBe(false);
    expect(
      registration({ provider: 'p'.repeat(MAX_CUSTOM_ROUTER_PROVIDER_ID_LENGTH + 1) }).success
    ).toBe(false);
  });

  it('names the bounded field in the issue path', () => {
    const result = registration({ model: `${atModelLimit}a` });

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(['entry', 'model']);
  });

  it('bounds the variant and modality collections', () => {
    const variants = Array.from({ length: MAX_CLIENT_VARIANTS }, (_, index) => `variant-${index}`);
    expect(registration({ variants }).success).toBe(true);
    expect(registration({ variants: [...variants, 'extra'] }).success).toBe(false);
    expect(registration({ variants: ['v'.repeat(MAX_CLIENT_VARIANT_LENGTH + 1)] }).success).toBe(
      false
    );

    const modalities = Array.from(
      { length: MAX_CLIENT_INPUT_MODALITIES },
      (_, index) => `modality-${index}`
    );
    expect(
      registration({
        capabilities: { ...clientEntry.capabilities, inputModalities: modalities },
      }).success
    ).toBe(true);
    expect(
      registration({
        capabilities: { ...clientEntry.capabilities, inputModalities: [...modalities, 'extra'] },
      }).success
    ).toBe(false);
    expect(
      registration({
        capabilities: {
          ...clientEntry.capabilities,
          inputModalities: ['m'.repeat(MAX_CLIENT_INPUT_MODALITY_LENGTH + 1)],
        },
      }).success
    ).toBe(false);
  });

  it('requires finite, bounded context lengths and prices', () => {
    const withCapabilities = (overrides: Record<string, unknown>) =>
      registration({ capabilities: { ...clientEntry.capabilities, ...overrides } }).success;
    const withPricing = (pricing: null | Record<string, unknown>) =>
      registration({ pricing }).success;

    expect(withCapabilities({ contextLength: null })).toBe(true);
    expect(withCapabilities({ contextLength: MAX_CLIENT_CONTEXT_LENGTH + 1 })).toBe(false);
    expect(withCapabilities({ contextLength: Number.POSITIVE_INFINITY })).toBe(false);
    expect(withPricing(null)).toBe(true);
    expect(withPricing({ inputPerMTokUsd: 0, outputPerMTokUsd: 0 })).toBe(true);
    expect(
      withPricing({ inputPerMTokUsd: MAX_CLIENT_PRICE_PER_MTOK_USD + 1, outputPerMTokUsd: 0 })
    ).toBe(false);
    expect(withPricing({ inputPerMTokUsd: Number.POSITIVE_INFINITY, outputPerMTokUsd: 0 })).toBe(
      false
    );
    expect(withPricing({ inputPerMTokUsd: 0, outputPerMTokUsd: Number.NaN })).toBe(false);
  });

  it('accepts a maximal realistic pool and bounds the default entry key on create', () => {
    const entries = Array.from({ length: 20 }, (_, index) =>
      client({ model: `${'m'.repeat(MAX_CUSTOM_ROUTER_MODEL_ID_LENGTH - 4)}${index}` })
    );
    const create = {
      scope: 'user' as const,
      slug: 'maximal',
      name: 'Maximal',
      baseRouter: 'efficient' as const,
      mode: 'cost_per_accuracy' as const,
      entries,
      defaultEntryKey: customRouterEntryKey(entries[0]),
    };

    expect(CreateCustomRouterRequestSchema.safeParse(create).success).toBe(true);
    expect(
      CreateCustomRouterRequestSchema.safeParse({
        ...create,
        entries: [gatewayEntry],
        defaultEntryKey: `gateway:${'a'.repeat(MAX_CUSTOM_ROUTER_ENTRY_KEY_LENGTH)}`,
      }).success
    ).toBe(false);
  });

  it('keeps parsing stored definitions and summaries outside the budget', () => {
    const stored = client({
      model: `${atModelLimit}a`,
      variants: ['v'.repeat(MAX_CLIENT_VARIANT_LENGTH + 1)],
    });
    const key = `client:ollama/${stored.model}`;

    expect(ClientCustomRouterEntrySchema.safeParse(stored).success).toBe(true);
    expect(
      CustomRouterDefinitionSchema.safeParse({
        ...definition,
        entries: [stored],
        defaultEntryKey: key,
      }).success
    ).toBe(true);
    expect(
      CustomRouterSummarySchema.safeParse({
        id: definition.id,
        scope: 'user',
        slug: 'my-router',
        name: 'My Router',
        modelId: 'kilo-auto/custom/my-router',
        baseRouter: 'efficient',
        mode: 'cost_per_accuracy',
        defaultEntryKey: key,
        canEdit: true,
        entries: [{ key, entry: stored, needsClientEval: true, variants: [] }],
      }).success
    ).toBe(true);
  });
});

const definition = {
  id: '3f0d6b1c-9c1e-4b6a-8e4d-2a0f7f5a1b2c',
  ownerType: 'user' as const,
  ownerId: 'oauth/user-1',
  slug: 'my-router',
  name: 'My Router',
  baseRouter: 'efficient' as const,
  mode: 'cost_per_accuracy' as const,
  entries: [gatewayEntry, clientEntry],
  defaultEntryKey: 'gateway:anthropic/claude-sonnet-4',
};

describe('CustomRouterDefinitionSchema', () => {
  it('accepts a definition whose default entry key names a pool entry', () => {
    expect(CustomRouterDefinitionSchema.parse(definition).entries).toHaveLength(2);
  });

  it('rejects a default entry key outside the pool and the reserved personal slug', () => {
    expect(
      CustomRouterDefinitionSchema.safeParse({ ...definition, defaultEntryKey: 'gateway:nope' })
        .success
    ).toBe(false);
    expect(CustomRouterDefinitionSchema.safeParse({ ...definition, slug: 'org' }).success).toBe(
      false
    );
    expect(
      CustomRouterDefinitionSchema.safeParse({
        ...definition,
        ownerType: 'org',
        ownerId: 'org-1',
        slug: 'org',
      }).success
    ).toBe(true);
  });
});

describe('web API request schemas', () => {
  it('validates create requests against the pool', () => {
    const create = {
      scope: 'user' as const,
      slug: 'my-router',
      name: 'My Router',
      baseRouter: 'efficient' as const,
      mode: 'cost_per_accuracy' as const,
      entries: [gatewayEntry, clientEntry],
      defaultEntryKey: 'gateway:anthropic/claude-sonnet-4',
    };
    expect(CreateCustomRouterRequestSchema.safeParse(create).success).toBe(true);
    expect(
      CreateCustomRouterRequestSchema.safeParse({ ...create, defaultEntryKey: 'missing' }).success
    ).toBe(false);
  });

  it('requires an update to change a field and keeps the default key inside the pool', () => {
    expect(UpdateCustomRouterRequestSchema.safeParse({}).success).toBe(false);
    expect(UpdateCustomRouterRequestSchema.safeParse({ name: 'Renamed' }).success).toBe(true);
    expect(UpdateCustomRouterRequestSchema.safeParse({ entries: [gatewayEntry] }).success).toBe(
      false
    );
    expect(
      UpdateCustomRouterRequestSchema.safeParse({
        entries: [gatewayEntry],
        defaultEntryKey: 'nope',
      }).success
    ).toBe(false);
    expect(
      UpdateCustomRouterRequestSchema.safeParse({
        entries: [gatewayEntry],
        defaultEntryKey: 'gateway:anthropic/claude-sonnet-4',
      }).success
    ).toBe(true);
    expect(
      UpdateCustomRouterRequestSchema.safeParse({
        defaultEntryKey: 'gateway:anthropic/claude-sonnet-4',
      }).success
    ).toBe(true);
  });

  it('builds the web REST paths', () => {
    expect(customRouterPath('org', 'my-router')).toBe(
      '/api/auto-routing/custom-routers/org/my-router'
    );
    expect(customRouterClientEntriesPath('user', 'my-router')).toBe(
      '/api/auto-routing/custom-routers/user/my-router/client-entries'
    );
  });
});

describe('public decide API', () => {
  it('accepts a custom router model ID and rejects others', () => {
    const request = {
      model: 'kilo-auto/custom/org/my-router',
      messages: [{ role: 'user', content: 'hi' }],
      sessionId: null,
      clientEntries: [{ provider: 'ollama', model: 'qwen3:32b' }],
    };
    expect(CustomRouterDecideRequestSchema.safeParse(request).success).toBe(true);
    expect(
      CustomRouterDecideRequestSchema.safeParse({ ...request, model: 'kilo-auto/efficient' })
        .success
    ).toBe(false);
  });

  it('bounds decide metadata fields at the gateway header limit', () => {
    const request = {
      model: 'kilo-auto/custom/org/my-router',
      messages: [{ role: 'user', content: 'hi' }],
      sessionId: null,
      clientEntries: [],
    };
    const atLimit = 'x'.repeat(MAX_DECIDE_METADATA_LENGTH);
    for (const field of ['sessionId', 'machineId', 'clientRequestId', 'mode'] as const) {
      expect(
        CustomRouterDecideRequestSchema.safeParse({ ...request, [field]: atLimit }).success
      ).toBe(true);
      expect(
        CustomRouterDecideRequestSchema.safeParse({ ...request, [field]: `${atLimit}x` }).success
      ).toBe(false);
    }
  });

  it('rejects a response whose model does not name its entry', () => {
    const response = {
      decision: {
        entry: { kind: 'client', provider: 'ollama', model: 'qwen3:32b' },
        model: 'ollama/qwen3:32b',
        variant: null,
        stale: false,
        fallback: false,
        sticky: false,
        taskType: null,
        subtaskType: null,
        tableVersion: null,
      },
      decisionId: 'v1.abc.def',
    };
    expect(CustomRouterDecideResponseSchema.safeParse(response).success).toBe(false);
    expect(
      CustomRouterDecideResponseSchema.safeParse({
        ...response,
        decision: { ...response.decision, model: 'client:ollama/qwen3:32b' },
      }).success
    ).toBe(true);
  });

  it('keeps the classification on a fallback decision', () => {
    const decision = {
      entry: { kind: 'gateway', model: 'anthropic/claude-sonnet-4' },
      model: 'anthropic/claude-sonnet-4',
      variant: null,
      stale: false,
      fallback: true,
      sticky: false,
      taskType: 'debugging',
      subtaskType: 'bug_fixing',
      tableVersion: null,
    };
    expect(
      CustomRouterDecideResponseSchema.parse({ decision, decisionId: 'v1.abc.def' }).decision
    ).toMatchObject({ fallback: true, taskType: 'debugging', subtaskType: 'bug_fixing' });
  });

  it('maps every error code to a status', () => {
    for (const code of CustomRouterErrorCodeSchema.options) {
      expect(CUSTOM_ROUTER_ERROR_HTTP_STATUS[code]).toBeGreaterThanOrEqual(400);
      expect(
        CustomRouterErrorResponseSchema.safeParse({ error: { code, message: 'nope' } }).success
      ).toBe(true);
    }
    expect(CUSTOM_ROUTER_ERROR_HTTP_STATUS.custom_router_unavailable).toBe(422);
    expect(CUSTOM_ROUTER_ERROR_HTTP_STATUS.quota_exceeded).toBe(429);
    expect(
      CustomRouterErrorResponseSchema.parse({
        error: { code: 'quota_exceeded', message: 'm', retryAt: '2026-10-17T00:00:00.000Z' },
      }).error.retryAt
    ).toBe('2026-10-17T00:00:00.000Z');
  });
});

describe('auto decision tokens', () => {
  it('round trips a signed payload', async () => {
    const token = await signAutoDecision(decisionPayload, DECISION_SECRET);
    expect(token.startsWith('v1.')).toBe(true);
    expect(token.split('.')).toHaveLength(3);
    expect(AUTO_DECISION_HEADER).toBe('x-kilo-auto-decision');
    await expect(verifyAutoDecision(token, DECISION_SECRET, 1_000)).resolves.toEqual({
      ok: true,
      payload: decisionPayload,
    });
  });

  it('rejects a tampered payload in constant time', async () => {
    const token = await signAutoDecision(decisionPayload, DECISION_SECRET);
    const [version, payload, signature] = token.split('.');
    const flip = (value: string, at: number) =>
      `${value.slice(0, at)}${value[at] === 'B' ? 'C' : 'B'}${value.slice(at + 1)}`;
    await expect(
      verifyAutoDecision(`${version}.${flip(payload, 8)}.${signature}`, DECISION_SECRET, 1_000)
    ).resolves.toEqual({ ok: false, reason: 'bad_signature' });
    await expect(
      verifyAutoDecision(`${version}.${payload}.${flip(signature, 8)}`, DECISION_SECRET, 1_000)
    ).resolves.toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('rejects a token whose signature or payload is non-canonical', async () => {
    const token = await signAutoDecision(decisionPayload, DECISION_SECRET);
    const [version, payload, signature] = token.split('.');
    await expect(
      verifyAutoDecision(`${version}.${payload}.${signature.slice(0, -1)}`, DECISION_SECRET, 1_000)
    ).resolves.toEqual({ ok: false, reason: 'malformed' });
    await expect(
      verifyAutoDecision(`${version}.${payload}.${signature}=`, DECISION_SECRET, 1_000)
    ).resolves.toEqual({ ok: false, reason: 'malformed' });
  });

  it('round trips the signed pool identity a retirement fallback needs', async () => {
    const pinned = {
      ...decisionPayload,
      entryModel: 'anthropic/claude-sonnet-4',
      servingFallback: true as const,
      servingPinModel: 'anthropic/claude-sonnet-4.5',
      servingFallbackTarget: 'anthropic/claude-sonnet-4.6',
    };
    await expect(
      verifyAutoDecision(await signAutoDecision(pinned, DECISION_SECRET), DECISION_SECRET, 1_000)
    ).resolves.toEqual({ ok: true, payload: pinned });
  });

  it('refuses a fallback marker without the entry, pin and target it retires', async () => {
    const signed = (overrides: Record<string, unknown>) =>
      signAutoDecision({ ...decisionPayload, ...overrides }, DECISION_SECRET);

    await expect(signed({ servingFallback: true })).rejects.toThrow(/entryModel/);
    await expect(
      signed({
        entryModel: 'anthropic/claude-sonnet-4',
        servingFallback: true,
      })
    ).rejects.toThrow(/servingPinModel/);
    await expect(
      signed({
        entryModel: 'anthropic/claude-sonnet-4',
        servingFallback: true,
        servingPinModel: 'anthropic/claude-sonnet-4.5',
      })
    ).rejects.toThrow(/servingFallbackTarget/);
  });

  it('refuses a fallback proof without the marker that scopes it', async () => {
    const signed = (overrides: Record<string, unknown>) =>
      signAutoDecision({ ...decisionPayload, ...overrides }, DECISION_SECRET);

    await expect(signed({ servingPinModel: 'anthropic/claude-sonnet-4.5' })).rejects.toThrow(
      /servingPinModel/
    );
    await expect(signed({ servingFallbackTarget: 'anthropic/claude-sonnet-4.6' })).rejects.toThrow(
      /servingFallbackTarget/
    );
  });

  it('rejects a signature from another secret', async () => {
    const token = await signAutoDecision(decisionPayload, 'other-secret');
    await expect(verifyAutoDecision(token, DECISION_SECRET, 1_000)).resolves.toEqual({
      ok: false,
      reason: 'bad_signature',
    });
  });

  it('rejects a token whose expiry exceeds the decision lifetime', async () => {
    const nowMs = 1_000;
    const longLived = await signAutoDecision(
      { ...decisionPayload, expiresAt: nowMs + AUTO_DECISION_TTL_MS + 60_000 },
      DECISION_SECRET
    );
    await expect(verifyAutoDecision(longLived, DECISION_SECRET, nowMs)).resolves.toEqual({
      ok: false,
      reason: 'malformed',
    });
    const fullLifetime = await signAutoDecision(
      { ...decisionPayload, expiresAt: nowMs + AUTO_DECISION_TTL_MS },
      DECISION_SECRET
    );
    await expect(verifyAutoDecision(fullLifetime, DECISION_SECRET, nowMs)).resolves.toMatchObject({
      ok: true,
    });
  });

  it('rejects expired and malformed tokens', async () => {
    const expired = await signAutoDecision(
      { ...decisionPayload, expiresAt: 1_000 },
      DECISION_SECRET
    );
    await expect(verifyAutoDecision(expired, DECISION_SECRET, 1_000)).resolves.toEqual({
      ok: false,
      reason: 'expired',
    });
    await expect(verifyAutoDecision('nonsense', DECISION_SECRET, 1_000)).resolves.toEqual({
      ok: false,
      reason: 'malformed',
    });
    await expect(verifyAutoDecision('v2.a.b', DECISION_SECRET, 1_000)).resolves.toEqual({
      ok: false,
      reason: 'malformed',
    });
    await expect(verifyAutoDecision('v1.!!!.!!!', DECISION_SECRET, 1_000)).resolves.toEqual({
      ok: false,
      reason: 'malformed',
    });
    const valid = await signAutoDecision(decisionPayload, DECISION_SECRET);
    await expect(
      verifyAutoDecision(`v1.${valid.split('.')[1]}.${valid.split('.')[2]}`, 'y', 2_000)
    ).resolves.toEqual({ ok: false, reason: 'bad_signature' });
  });
});

describe('client eval schemas', () => {
  it('carries entry refs in a plan item and a bare score in the result response', () => {
    expect(
      ClientEvalPlanResponseSchema.safeParse({
        baseRouter: 'efficient',
        engineIdentity: 'router:v4:datasetHash',
        repetitions: 3,
        items: [
          {
            entry: { kind: 'client', provider: 'ollama', model: 'qwen3:32b' },
            variant: null,
            caseId: 'case-1',
            rep: 0,
          },
        ],
      }).success
    ).toBe(true);
    expect(ClientEvalResultResponseSchema.safeParse({ score: 0.5 }).success).toBe(true);
    expect(ClientEvalResultResponseSchema.safeParse({ score: 1.5 }).success).toBe(false);
  });
});

describe('internal custom router context', () => {
  const clientKey = customRouterEntryKey(clientEntry);
  const context = {
    ownerType: 'org',
    ownerId: 'org-1',
    baseRouter: 'frontier',
    entries: [gatewayEntry, clientEntry],
    clientEvalEntryKeys: [clientKey],
  };

  it('requires every client entry to be measured by the owner CLI', () => {
    expect(CustomRouterBenchmarkContextSchema.safeParse(context).success).toBe(true);
    const unlisted = CustomRouterBenchmarkContextSchema.safeParse({
      ...context,
      clientEvalEntryKeys: [],
    });
    expect(unlisted.error?.issues.map(issue => issue.path)).toEqual([['entries', 1]]);
  });

  it('rejects client eval keys outside the pool and duplicates', () => {
    const result = CustomRouterBenchmarkContextSchema.safeParse({
      ...context,
      clientEvalEntryKeys: [clientKey, clientKey, 'gateway:other/model'],
    });
    // The membership pass runs first, then the duplicate pass over the whole array.
    expect(result.error?.issues.map(issue => [issue.path, issue.message])).toEqual([
      [['clientEvalEntryKeys', 2], 'clientEvalEntryKeys must name a pool entry'],
      [['clientEvalEntryKeys', 1], `Duplicate client eval entry ${clientKey}`],
    ]);
  });

  it('embeds an optional paused benchmark summary in status and router responses', () => {
    const paused = {
      reason: 'insufficient funds',
      pausedModels: ['anthropic/claude-sonnet-4'],
    };
    const routerId = '00000000-0000-4000-8000-000000000001';
    expect(CustomRouterStatusRequestSchema.safeParse({ ...context, routerId }).success).toBe(true);
    expect(CustomRouterStatusRequestSchema.safeParse(context).success).toBe(true);
    expect(
      CustomRouterStatusBatchRequestSchema.safeParse({ requests: [{ ...context, routerId }] })
        .success
    ).toBe(true);
    expect(
      CustomRouterStatusRequestSchema.safeParse({ ...context, routerId: 'nope' }).success
    ).toBe(false);
    const statusResponse = {
      entries: [],
      pausedBenchmark: paused,
      activeBenchmark: { status: 'preparing' as const },
    };
    expect(CustomRouterStatusResponseSchema.safeParse(statusResponse).success).toBe(true);
    expect(CustomRouterStatusResponseSchema.safeParse({ entries: [] }).success).toBe(true);
    expect(
      CustomRouterStatusResponseSchema.safeParse({
        entries: [],
        activeBenchmark: { status: 'paused' },
      }).success
    ).toBe(false);
    expect(
      CustomRouterStatusResponseSchema.safeParse({ ...statusResponse, pausedBenchmark: null })
        .success
    ).toBe(true);
    const summary = {
      id: routerId,
      scope: 'user',
      slug: 'my-router',
      name: 'My Router',
      modelId: 'kilo-auto/custom/user/my-router',
      baseRouter: 'efficient',
      mode: 'cost_per_accuracy',
      defaultEntryKey: 'gateway:anthropic/claude-sonnet-4',
      canEdit: true,
      entries: [
        {
          key: 'gateway:anthropic/claude-sonnet-4',
          entry: gatewayEntry,
          needsClientEval: false,
          variants: [],
        },
      ],
      pausedBenchmark: paused,
    };
    expect(CustomRouterSummarySchema.safeParse(summary).success).toBe(true);
    expect(CustomRouterSummarySchema.safeParse({ ...summary, pausedBenchmark: null }).success).toBe(
      true
    );
    expect(
      CustomRouterSummarySchema.safeParse({ ...summary, pausedBenchmark: { reason: null } }).success
    ).toBe(false);
  });

  it('accepts an optional resolved alias target on status and list entries', () => {
    const key = 'gateway:~vendor/latest';
    for (const aliasTarget of ['vendor/model-3', null]) {
      expect(
        CustomRouterStatusResponseSchema.safeParse({
          entries: [{ key, aliasTarget, variants: [] }],
        }).success
      ).toBe(true);
    }
    expect(
      CustomRouterStatusResponseSchema.safeParse({
        entries: [{ key, aliasTarget: 42, variants: [] }],
      }).success
    ).toBe(false);
    const summary = {
      id: '00000000-0000-4000-8000-000000000001',
      scope: 'user',
      slug: 'my-router',
      name: 'My Router',
      modelId: 'kilo-auto/custom/user/my-router',
      baseRouter: 'efficient',
      mode: 'cost_per_accuracy',
      defaultEntryKey: key,
      canEdit: true,
      entries: [
        {
          key,
          entry: { kind: 'gateway', model: '~vendor/latest' },
          needsClientEval: false,
          aliasTarget: null,
          variants: [],
        },
      ],
    };
    expect(CustomRouterSummarySchema.safeParse(summary).success).toBe(true);
    expect(
      CustomRouterSummarySchema.safeParse({
        ...summary,
        entries: [{ ...summary.entries[0], aliasTarget: 42 }],
      }).success
    ).toBe(false);
  });

  it('bounds and positionally shapes batch status requests and results', () => {
    expect(CustomRouterStatusBatchRequestSchema.safeParse({ requests: [context] }).success).toBe(
      true
    );
    expect(CustomRouterStatusBatchRequestSchema.safeParse({ requests: [] }).success).toBe(false);
    expect(
      CustomRouterStatusBatchRequestSchema.safeParse({
        requests: Array.from({ length: MAX_CUSTOM_ROUTER_STATUS_BATCH_SIZE + 1 }, () => context),
      }).success
    ).toBe(false);
    const response = CustomRouterStatusBatchResponseSchema.safeParse({
      results: [
        {
          ok: true,
          entries: [
            {
              key: clientKey,
              variants: [
                {
                  variant: null,
                  status: 'missing',
                  failureReason: null,
                  linked: false,
                  availability: 'unbenchmarked',
                },
              ],
            },
          ],
        },
        { ok: false, error: 'benchmark config not set for the frontier router' },
      ],
    });
    expect(response.success).toBe(true);
  });

  it('accepts uploads only for entries the owner CLI measures', () => {
    const upload = {
      ...context,
      routerId: '00000000-0000-4000-8000-000000000000',
      engineIdentity: 'frontier:v4:datasetHash',
      variant: null,
      caseId: 'case-1',
      rep: 0,
      output: 'answer',
      costUsd: 0,
      durationMs: 10,
      exitCode: 0,
      timedOut: false,
      billing: { userId: 'user-1', organizationId: 'org-1' },
    };
    expect(
      InternalClientEvalResultRequestSchema.safeParse({
        ...upload,
        entry: toCustomRouterEntryRef(clientEntry),
      }).success
    ).toBe(true);
    const platformMeasured = InternalClientEvalResultRequestSchema.safeParse({
      ...upload,
      entry: gatewayEntry,
    });
    expect(platformMeasured.error?.issues.map(issue => issue.path)).toEqual([['entry']]);
  });
});

describe('custom router benchmark context', () => {
  const directByokEntry: CustomRouterEntry = {
    kind: 'gateway',
    model: 'synthetic/hf:zai-org/GLM-5.1',
  };
  const privateProviderEntry: CustomRouterEntry = {
    kind: 'gateway',
    model: 'private-a1b2c3d4e5/acme/coder',
  };

  it('selects only client entries and gateway entries the platform key cannot serve', () => {
    expect(requiresClientEval(gatewayEntry)).toBe(false);
    expect(requiresClientEval(directByokEntry)).toBe(true);
    expect(requiresClientEval(privateProviderEntry)).toBe(true);
    expect(requiresClientEval(clientEntry)).toBe(true);
  });

  it('builds a validated context whose client eval keys match the predicate', () => {
    const router = {
      ownerType: 'org' as const,
      ownerId: 'org-1',
      baseRouter: 'frontier' as const,
      entries: [gatewayEntry, directByokEntry, privateProviderEntry, clientEntry],
    };
    expect(customRouterBenchmarkContext(router)).toEqual({
      ownerType: 'org',
      ownerId: 'org-1',
      baseRouter: 'frontier',
      entries: router.entries,
      clientEvalEntryKeys: [directByokEntry, privateProviderEntry, clientEntry].map(
        customRouterEntryKey
      ),
    });
  });

  it('derives client eval keys from the trimmed entries', () => {
    const paddedGateway = {
      kind: 'gateway' as const,
      model: ' synthetic/hf:zai-org/GLM-5.1 ',
    };
    const paddedClient = {
      ...clientEntry,
      provider: ' ollama ',
      model: ' qwen3:32b ',
    };
    const context = customRouterBenchmarkContext({
      ownerType: 'org',
      ownerId: 'org-1',
      baseRouter: 'frontier',
      entries: [paddedGateway, paddedClient],
    });
    expect(context.entries).toEqual([
      { kind: 'gateway', model: 'synthetic/hf:zai-org/GLM-5.1' },
      { ...clientEntry, provider: 'ollama', model: 'qwen3:32b' },
    ]);
    expect(context.clientEvalEntryKeys).toEqual([
      'gateway:synthetic/hf:zai-org/GLM-5.1',
      'client:ollama/qwen3:32b',
    ]);
  });

  it('rejects a context that fails schema validation instead of returning it unvalidated', () => {
    expect(() =>
      customRouterBenchmarkContext({
        ownerType: 'org',
        ownerId: 'org-1',
        baseRouter: 'frontier',
        entries: [gatewayEntry, gatewayEntry],
      })
    ).toThrow();
  });
});

describe('custom router serving pins', () => {
  const ALIAS = '~vendor/latest';
  const PINNED = 'vendor/current';
  const pin = {
    model: PINNED,
    pinnedAt: '2026-11-20T00:00:00.000Z',
    requestId: '33333333-3333-4333-8333-333333333333',
    confirmedAt: '2026-11-20T00:00:00.000Z',
  };
  const aliasEntry = { kind: 'gateway' as const, model: ALIAS, servingPin: pin };

  it('accepts a saved pin on a read entry and refuses a virtual target', () => {
    expect(GatewayCustomRouterEntrySchema.safeParse(aliasEntry).success).toBe(true);
    expect(
      GatewayCustomRouterEntrySchema.safeParse({
        kind: 'gateway',
        model: ALIAS,
        servingPin: { ...pin, model: 'kilo-auto/efficient' },
      }).success
    ).toBe(false);
  });

  it('ignores a client-sent pin on write so only the settlement can set one', () => {
    const parsed = CustomRouterEntriesSchema.parse([aliasEntry]);
    expect(parsed[0]).toMatchObject({ servingPin: pin });
    const written = CreateCustomRouterRequestSchema.parse({
      scope: 'user',
      slug: 'mine',
      name: 'Mine',
      baseRouter: 'efficient',
      mode: 'cost_per_accuracy',
      entries: [aliasEntry],
      defaultEntryKey: `gateway:${ALIAS}`,
    });
    expect(written.entries[0]).toEqual({ kind: 'gateway', model: ALIAS });
  });

  it('parses an observed pin and still refuses a virtual target', () => {
    const observed = {
      model: PINNED,
      pinnedAt: '2026-11-20T00:00:00.000Z',
      source: 'observed' as const,
    };
    const aliasWithObserved = { kind: 'gateway' as const, model: ALIAS, servingPin: observed };
    expect(GatewayCustomRouterEntrySchema.safeParse(aliasWithObserved).success).toBe(true);
    expect(
      GatewayCustomRouterEntrySchema.safeParse({
        ...aliasWithObserved,
        servingPin: { ...observed, model: 'kilo-auto/efficient' },
      }).success
    ).toBe(false);
    expect(
      CustomRouterServingPinSchema.safeParse({ ...observed, source: 'confirmed' }).success
    ).toBe(false);
  });

  it('accepts a decision that dispatches the pin and refuses one that does not', () => {
    const decision = {
      entry: { kind: 'gateway' as const, model: ALIAS },
      model: PINNED,
      servingPin: pin,
      variant: null,
      stale: false,
      fallback: false,
      sticky: false,
      taskType: 'implementation',
      subtaskType: 'feature_development',
      tableVersion: 'v1',
    };
    expect(CustomRouterDecideResponseSchema.shape.decision.safeParse(decision).success).toBe(true);
    expect(
      CustomRouterDecideResponseSchema.shape.decision.safeParse({
        ...decision,
        model: 'vendor/other',
      }).success
    ).toBe(false);
    expect(
      CustomRouterDecideResponseSchema.shape.decision.safeParse({
        ...decision,
        servingPin: undefined,
      }).success
    ).toBe(false);
  });

  it('dispatches the pin only when it is usable and not denied', () => {
    const usablePins = new Map([[`gateway:${ALIAS}`, PINNED]]);
    expect(customRouterEntryDispatch(aliasEntry, { usablePins })).toEqual({
      model: PINNED,
      pinned: true,
    });
    expect(
      customRouterEntryDispatch(aliasEntry, { usablePins, deniedModelIds: new Set([PINNED]) })
    ).toBeNull();
    expect(
      customRouterEntryDispatch(aliasEntry, { usablePins, deniedModelIds: new Set([ALIAS]) })
    ).toBeNull();
    expect(customRouterEntryDispatch(aliasEntry)).toEqual({ model: ALIAS, pinned: false });
    expect(customRouterEntryDispatch(clientEntry, { usablePins })).toEqual({
      model: customRouterCandidateModel(clientEntry),
      pinned: false,
    });
  });

  it('lets a globally ready measurement win over any owner request state', () => {
    const global = ['ready', 'stale', 'permanent_failure', 'alias_rebenchmark_needed'] as const;
    for (const availability of global) {
      expect(
        customRouterAvailabilityWithRequest(availability, { status: 'paused', reason: 'no_funds' })
      ).toBe(availability);
    }
    expect(customRouterAvailabilityWithRequest('unbenchmarked', { status: 'active' })).toBe(
      'benchmarking'
    );
    expect(
      customRouterAvailabilityWithRequest('unbenchmarked', { status: 'paused', reason: 'no_funds' })
    ).toBe('paused');
    expect(customRouterAvailabilityWithRequest('unbenchmarked', null)).toBe('unbenchmarked');
  });

  it('refuses a pin request whose target is not a concrete gateway model', () => {
    const request = {
      routerId: '11111111-1111-4111-8111-111111111111',
      ownerType: 'user',
      ownerId: 'user-1',
      poolVersion: 'v1',
      requestId: '33333333-3333-4333-8333-333333333333',
      confirmedAt: '2026-11-20T00:00:00.000Z',
      aliases: [{ model: ALIAS, target: 'kilo-auto/custom/mine' }],
    };
    expect(CustomRouterPoolPinsRequestSchema.safeParse(request).success).toBe(false);
    expect(
      CustomRouterPoolPinsRequestSchema.safeParse({
        ...request,
        aliases: [{ model: ALIAS, target: PINNED }],
      }).success
    ).toBe(true);
  });

  it('classifies every skipped pin reason as adoption or refusal in the shared contract', () => {
    const expected: Record<
      (typeof CustomRouterPoolPinsSkippedReasonSchema.options)[number],
      boolean
    > = {
      pool_changed: false,
      entry_missing: false,
      not_a_gateway_entry: false,
      link_applies: false,
      unchanged: true,
      superseded: true,
    };
    expect(Object.keys(expected).sort()).toEqual(
      [...CustomRouterPoolPinsSkippedReasonSchema.options].sort()
    );
    for (const reason of CustomRouterPoolPinsSkippedReasonSchema.options) {
      expect(isCustomRouterPoolPinsSkippedReasonAdoption(reason)).toBe(expected[reason]);
    }
  });
});
