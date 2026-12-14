import { beforeEach, describe, expect, test } from '@jest/globals';
import {
  getProvider,
  previewByokRouting,
  type ByokRoutePreviewStep,
  type GetProviderResult,
  type ProviderRoute,
} from '@kilocode/web-shared/lib/ai-gateway/providers/get-provider';
import { getProviderInput } from '@kilocode/web-shared/tests/helpers/get-provider-input.helper';
import { expectProviderResult } from '@kilocode/web-shared/tests/helpers/get-provider-result.helper';
import {
  KiloRoutingDecisionRecordSchema,
  type ProviderRoutingDecision,
} from '@kilocode/web-shared/lib/ai-gateway/providers/routing-decision';
import {
  findDirectByokCatalogModels,
  getDirectByokCatalogModelId,
  getDirectByokModel,
  type DirectByokCatalogModel,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import { apiKeyUpstream } from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/types';
import syntheticDefinition from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/synthetic';
import {
  BYOK_KEYS_UNREADABLE,
  getModelGatewayUserByokProviders,
  getModelInferenceUserByokProviders,
  type StoredByokKeys,
} from '@kilocode/web-shared/lib/ai-gateway/byok';
import type * as byokModule from '@kilocode/web-shared/lib/ai-gateway/byok';
import type * as directByokModule from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import type * as chatGptRoutingModule from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing';
import { checkOpenAiChatGptByok } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing';
import type * as claudeBillingRoutingModule from '@kilocode/web-shared/lib/ai-gateway/claude-billing/routing';
import { checkClaudeBilling } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/routing';
import {
  canRouteToVercel,
  shouldRouteToVercel,
} from '@kilocode/web-shared/lib/ai-gateway/providers/vercel';
import { OPENROUTER } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/openrouter';
import type * as gatewayModels from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import type { GatewayChatApiKind } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import type { UserByokProviderId } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import { createAnonymousContext } from '@kilocode/web-shared/lib/anonymous';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { byok_api_keys, type User } from '@kilocode/db/schema';
import {
  testByokEnvelope,
  useFakeByokKms,
} from '@kilocode/web-shared/tests/helpers/byok-kms.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

// The fixture is a listed model, not an empty catalog's fail-open admission result.
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache', () => ({
  ...jest.requireActual<typeof gatewayModels>(
    '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache'
  ),
  isValidOpenRouterModelId: async (id: string) => id === 'moonshotai/kimi-k2.6',
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/direct-byok', () => {
  const actual = jest.requireActual<typeof directByokModule>(
    '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok'
  );
  return {
    ...actual,
    findDirectByokCatalogModels: jest.fn(),
    getDirectByokModel: jest.fn(actual.getDirectByokModel),
    getDirectByokCatalogModelId: jest.fn(),
  };
});
jest.mock('@kilocode/web-shared/lib/ai-gateway/byok', () => ({
  ...jest.requireActual<typeof byokModule>('@kilocode/web-shared/lib/ai-gateway/byok'),
  getModelInferenceUserByokProviders: jest.fn(),
  getModelGatewayUserByokProviders: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing', () => ({
  ...jest.requireActual<typeof chatGptRoutingModule>(
    '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing'
  ),
  checkOpenAiChatGptByok: jest.fn(),
  getOpenAiChatGptCandidateModel: jest.fn(async (apiKind: GatewayChatApiKind) =>
    apiKind === 'responses' ? 'gpt-test' : null
  ),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/claude-billing/routing', () => ({
  ...jest.requireActual<typeof claudeBillingRoutingModule>(
    '@kilocode/web-shared/lib/ai-gateway/claude-billing/routing'
  ),
  checkClaudeBilling: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/vercel', () => ({
  canRouteToVercel: jest.fn(),
  shouldRouteToVercel: jest.fn(),
}));

const MODEL = 'moonshotai/kimi-k2.6';
const DIRECT_MODEL = 'synthetic/hf:moonshotai/Kimi-K2.6';

function catalogModel(
  id: 'synthetic',
  supportedChatApis: GatewayChatApiKind[]
): DirectByokCatalogModel {
  return {
    provider: {
      id,
      models_dev_id: id,
      provider_listing: syntheticDefinition.provider_listing,
      ...apiKeyUpstream({
        apiUrl: `https://${id}.example/v1`,
        supportedChatApis,
        responseTransforms: null,
      }),
      models: async () => [],
    },
    model: { id: 'kimi-k2.6', name: 'Kimi K2.6', context_length: 1, max_completion_tokens: 1 },
  };
}

function request(apiKind: GatewayChatApiKind): GatewayRequest {
  switch (apiKind) {
    case 'chat_completions':
      return { kind: apiKind, body: { model: MODEL, messages: [] } };
    case 'responses':
      return { kind: apiKind, body: { model: MODEL, input: 'hello' } };
    case 'messages':
      return { kind: apiKind, body: { model: MODEL, messages: [], max_tokens: 16 } };
    case 'generate_content':
      return { kind: apiKind, body: { model: MODEL, contents: [] } };
  }
}

type KeyFixture = {
  providerId: UserByokProviderId;
  catalogMode?: boolean;
  priority?: number;
  isEnabled?: boolean;
  /** The KMS service does not open the key. */
  unreadable?: boolean;
  /** Resolving the key fails unexpectedly, as for a key with no encryption envelope. */
  throws?: boolean;
};

function storedKeys(keys: KeyFixture[]): StoredByokKeys {
  return {
    keys: keys.map(({ providerId, catalogMode = false, priority, isEnabled = true }) => ({
      providerId,
      serveCatalogModels: catalogMode,
      isEnabled,
      priority,
    })),
    async decrypt(providerId) {
      const key = keys.find(candidate => candidate.providerId === providerId);
      if (key?.throws) throw new Error('BYOK key has no encryption envelope');
      if (key?.unreadable) return BYOK_KEYS_UNREADABLE;
      return {
        kind: 'decrypted',
        credential: { providerId, decryptedAPIKey: `${providerId}-secret` },
      };
    },
  };
}

type Run = {
  fallback: boolean;
  keys?: KeyFixture[];
  api?: GatewayChatApiKind;
  requestedModel?: string;
  user?: User | ReturnType<typeof createAnonymousContext>;
  organizationId?: string;
  /** The request named an auto model, which picked the requested model. */
  autoModel?: boolean;
};

type Routed = { result: GetProviderResult; decision: ProviderRoutingDecision };

async function run({
  fallback,
  keys = [],
  api = 'chat_completions',
  requestedModel = MODEL,
  user,
  organizationId,
  autoModel,
}: Run): Promise<Routed> {
  const decisions: ProviderRoutingDecision[] = [];
  const result = await getProvider(
    getProviderInput({
      requestedModel,
      request: request(api),
      user: user ?? (await insertTestUser()),
      organizationId,
      byokKiloCreditsFallback: fallback,
      ...(autoModel !== undefined && { autoModel }),
      loadStoredByokKeys: async () => storedKeys(keys),
      onDecision: decision => decisions.push(decision),
    })
  );
  expect(decisions).toHaveLength(1);
  const [decision] = decisions;
  KiloRoutingDecisionRecordSchema.parse({
    schema_version: 1,
    usage_id: crypto.randomUUID(),
    created_at: new Date().toISOString(),
    ...JSON.parse(JSON.stringify(decision)),
  });
  return { result, decision };
}

async function resolvedRoutes(result: GetProviderResult): Promise<(ProviderRoute | null)[]> {
  expectProviderResult(result);
  return Promise.all(result.routes.map(resolve => resolve()));
}

/** The decision's Kilo-credits fallback steps, which appear when a BYOK route could not serve. */
function fallbackSteps({ decision }: Routed) {
  return decision.steps.filter(step => step.step === 'kilo-credits-fallback');
}

/** Kilo's own route: gateway-paid, with no key, taken as the only route. */
async function expectKiloOnly({ result }: Routed) {
  const routes = await resolvedRoutes(result);
  expect(routes).toHaveLength(1);
  expect(routes[0]).toMatchObject({ userByok: null, bypassAccessCheck: false });
  expect(routes[0]?.kiloCreditsFallback).toBeUndefined();
  expect(['openrouter', 'vercel']).toContain(routes[0]?.provider.type);
}

function refused(...reasons: unknown[]) {
  return { kind: 'byok-kilo-credits-fallback-refused', reasons };
}

const NO_CUSTOM_LLM = { step: 'custom-llm', outcome: 'skipped', reason: 'no-match' } as const;

useFakeByokKms();

beforeEach(() => {
  jest.mocked(findDirectByokCatalogModels).mockResolvedValue([]);
  jest.mocked(getDirectByokModel).mockResolvedValue(null);
  jest.mocked(getDirectByokCatalogModelId).mockResolvedValue(null);
  jest.mocked(getModelInferenceUserByokProviders).mockResolvedValue(['moonshotai', 'anthropic']);
  jest.mocked(getModelGatewayUserByokProviders).mockResolvedValue(['openrouter']);
  jest.mocked(checkOpenAiChatGptByok).mockReset().mockResolvedValue(null);
  jest.mocked(checkClaudeBilling).mockReset().mockResolvedValue(null);
  jest.mocked(canRouteToVercel).mockResolvedValue(true);
  jest.mocked(shouldRouteToVercel).mockResolvedValue(true);
  jest.spyOn(console, 'debug').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

describe('missing model metadata', () => {
  test.each(['vercel-ai-gateway', 'moonshotai', 'synthetic', 'openrouter'] as const)(
    'gates the paid route for an unverified %s key and records the outcome',
    async providerId => {
      if (providerId === 'synthetic') {
        jest
          .mocked(findDirectByokCatalogModels)
          .mockImplementation(async (_id, _providers, unavailable) => {
            unavailable?.(syntheticDefinition);
            return [];
          });
      } else if (providerId === 'openrouter') {
        jest
          .mocked(getModelGatewayUserByokProviders)
          .mockImplementation(async (_id, unavailable) => {
            unavailable?.('openrouter');
            return [];
          });
      } else {
        jest.mocked(getModelInferenceUserByokProviders).mockResolvedValue(null);
      }
      const keys = [{ providerId, catalogMode: providerId === 'synthetic', throws: true }];
      const reasons = [
        { route: 'byok-key', provider_id: providerId, reason: 'metadata-unavailable' },
      ];
      const off = await run({ fallback: false, keys });
      expect(off.result).toEqual(refused(...reasons));
      expect(fallbackSteps(off)).toEqual([
        { step: 'kilo-credits-fallback', outcome: 'refused', reasons },
      ]);
      expect(off.decision.byok_candidates).toMatchObject([
        { provider_id: providerId, outcome: 'skipped', reason: 'metadata-unavailable' },
      ]);

      for (const setting of [{ fallback: true }, { fallback: false, autoModel: true }]) {
        const on = await run({ ...setting, keys });
        await expectKiloOnly(on);
        expect(fallbackSteps(on)).toEqual([
          { step: 'kilo-credits-fallback', outcome: 'fell-back', reasons },
        ]);
      }
    }
  );

  test('uses a verified owner key instead of uncertain keys with fallback off', async () => {
    jest.mocked(getModelInferenceUserByokProviders).mockResolvedValue(null);
    const { result } = await run({
      fallback: false,
      keys: [
        { providerId: 'moonshotai', priority: 0, throws: true },
        { providerId: 'openrouter', priority: 1 },
      ],
    });
    expect(await resolvedRoutes(result)).toMatchObject([
      { userByok: [{ providerId: 'openrouter' }] },
    ]);
  });

  test('prefers a retryable metadata failure to changing APIs when another key may serve', async () => {
    jest
      .mocked(findDirectByokCatalogModels)
      .mockResolvedValue([catalogModel('synthetic', ['responses'])]);
    jest.mocked(getModelInferenceUserByokProviders).mockResolvedValue(null);
    const routed = await run({
      fallback: false,
      keys: [
        { providerId: 'synthetic', catalogMode: true, priority: 0 },
        { providerId: 'moonshotai', priority: 1 },
      ],
    });
    expect(routed.result).toEqual(
      refused(
        { route: 'byok-key', provider_id: 'synthetic', reason: 'unsupported-api-kind' },
        { route: 'byok-key', provider_id: 'moonshotai', reason: 'metadata-unavailable' }
      )
    );
  });

  test('a missing list does not make a disabled or bespoke-only key a fallback', async () => {
    jest
      .mocked(findDirectByokCatalogModels)
      .mockImplementation(async (_id, _providers, unavailable) => {
        unavailable?.(syntheticDefinition);
        return [];
      });
    jest.mocked(getModelInferenceUserByokProviders).mockResolvedValue(null);
    const routed = await run({
      fallback: false,
      keys: [
        { providerId: 'synthetic', catalogMode: false },
        { providerId: 'moonshotai', isEnabled: false },
      ],
    });
    await expectKiloOnly(routed);
    expect(fallbackSteps(routed)).toEqual([]);
  });
});

describe('a catalog key that cannot serve', () => {
  test.each([false, true])(
    'a disabled key alone is an ordinary Kilo request, whatever the setting (falling back %s)',
    async fallback => {
      const routed = await run({
        fallback,
        keys: [{ providerId: 'moonshotai', isEnabled: false }],
      });

      await expectKiloOnly(routed);
      expect(fallbackSteps(routed)).toEqual([]);
      expect(routed.decision.byok_kilo_credits_fallback).toBe(fallback);
      expect(routed.decision.result).toMatchObject({
        kind: 'provider',
        route: 'kilo',
        payer: 'kilo',
      });
      expect(routed.decision.byok_candidates).toEqual([
        expect.objectContaining({
          provider_id: 'moonshotai',
          outcome: 'skipped',
          reason: 'disabled',
        }),
      ]);
    }
  );

  test('a disabled key next to an unreadable one is refused for the unreadable one only', async () => {
    const routed = await run({
      fallback: false,
      keys: [
        { providerId: 'moonshotai', priority: 0, isEnabled: false },
        { providerId: 'anthropic', priority: 1, unreadable: true },
      ],
    });

    const reasons = [
      { route: 'byok-key', provider_id: 'anthropic', reason: 'unreadable-credential' },
    ];
    expect(routed.result).toEqual({ kind: 'byok-key-unreadable' });
    expect(fallbackSteps(routed)).toEqual([
      { step: 'kilo-credits-fallback', outcome: 'refused', reasons },
    ]);
    expect(routed.decision.result).toEqual({ kind: 'byok-key-unreadable' });
  });

  test('a disabled key next to an unreadable one takes Kilo’s route, recorded before the Kilo step, when falling back is on', async () => {
    const routed = await run({
      fallback: true,
      keys: [
        { providerId: 'moonshotai', priority: 0, isEnabled: false },
        { providerId: 'anthropic', priority: 1, unreadable: true },
      ],
    });

    await expectKiloOnly(routed);
    expect(routed.decision.steps.slice(-2)).toEqual([
      {
        step: 'kilo-credits-fallback',
        outcome: 'fell-back',
        reasons: [{ route: 'byok-key', provider_id: 'anthropic', reason: 'unreadable-credential' }],
      },
      expect.objectContaining({ step: 'kilo', outcome: 'selected' }),
    ]);
    expect(routed.decision.byok_kilo_credits_fallback).toBe(true);
  });

  test.each([false, true])(
    'a later enabled key serves after a disabled one without reaching Kilo (falling back %s)',
    async fallback => {
      const routed = await run({
        fallback,
        keys: [
          { providerId: 'moonshotai', priority: 0, isEnabled: false },
          { providerId: 'anthropic', priority: 1 },
        ],
      });

      expectProviderResult(routed.result);
      expect((await routed.result.routes[0]())?.userByok).toEqual([
        { providerId: 'anthropic', decryptedAPIKey: 'anthropic-secret' },
      ]);
      expect(routed.result.routes).toHaveLength(fallback ? 2 : 1);
      expect(fallbackSteps(routed)).toEqual([]);
    }
  );

  describe('a Vercel AI Gateway key that provider settings keep from serving the model', () => {
    beforeEach(() => {
      jest
        .mocked(getModelGatewayUserByokProviders)
        .mockResolvedValue(['vercel-ai-gateway', 'openrouter']);
      jest.mocked(canRouteToVercel).mockResolvedValue(false);
      jest.mocked(shouldRouteToVercel).mockResolvedValue(false);
    });
    const reasons = [
      { route: 'byok-key', provider_id: 'vercel-ai-gateway', reason: 'provider-settings' },
    ];

    test('is refused when falling back is off', async () => {
      const routed = await run({ fallback: false, keys: [{ providerId: 'vercel-ai-gateway' }] });

      expect(routed.result).toEqual(refused(...reasons));
      expect(fallbackSteps(routed)).toEqual([
        { step: 'kilo-credits-fallback', outcome: 'refused', reasons },
      ]);
    });

    test('takes Kilo’s route when falling back is on', async () => {
      const routed = await run({ fallback: true, keys: [{ providerId: 'vercel-ai-gateway' }] });

      await expectKiloOnly(routed);
      expect(fallbackSteps(routed)).toEqual([
        { step: 'kilo-credits-fallback', outcome: 'fell-back', reasons },
      ]);
    });
  });

  describe('a catalog-mode key that serves the model only over another API', () => {
    beforeEach(() => {
      jest
        .mocked(findDirectByokCatalogModels)
        .mockResolvedValue([catalogModel('synthetic', ['chat_completions'])]);
    });
    const reasons = [
      { route: 'byok-key', provider_id: 'synthetic', reason: 'unsupported-api-kind' },
    ];

    test('fails with the API mismatch, and records the refusal, when falling back is off', async () => {
      const routed = await run({
        fallback: false,
        api: 'responses',
        keys: [{ providerId: 'synthetic', catalogMode: true }],
      });

      expect(routed.result).toMatchObject({
        kind: 'direct-byok-unsupported-api-kind',
        providerId: 'synthetic',
      });
      expect(fallbackSteps(routed)).toEqual([
        { step: 'kilo-credits-fallback', outcome: 'refused', reasons },
      ]);
    });

    test('keeps the key’s API refusal when Kilo’s gateways cannot serve the API either', async () => {
      const routed = await run({
        fallback: true,
        api: 'generate_content',
        keys: [{ providerId: 'synthetic', catalogMode: true }],
      });

      expect(routed.result).toMatchObject({
        kind: 'direct-byok-unsupported-api-kind',
        providerId: 'synthetic',
        supportedApiKinds: ['chat_completions'],
      });
    });

    test('takes Kilo’s route when falling back is on', async () => {
      const routed = await run({
        fallback: true,
        api: 'responses',
        keys: [{ providerId: 'synthetic', catalogMode: true }],
      });

      await expectKiloOnly(routed);
      expect(fallbackSteps(routed)).toEqual([
        { step: 'kilo-credits-fallback', outcome: 'fell-back', reasons },
      ]);
    });

    test.each([false, true])(
      'serves over an API the key supports (falling back %s)',
      async fallback => {
        const routed = await run({
          fallback,
          keys: [{ providerId: 'synthetic', catalogMode: true }],
        });

        expectProviderResult(routed.result);
        expect((await routed.result.routes[0]())?.userByok).toEqual([
          { providerId: 'synthetic', decryptedAPIKey: 'synthetic-secret' },
        ]);
        expect(fallbackSteps(routed)).toEqual([]);
      }
    );
  });

  describe('every serving key unreadable', () => {
    const keys: KeyFixture[] = [
      { providerId: 'moonshotai', priority: 0, unreadable: true },
      { providerId: 'anthropic', priority: 1, unreadable: true },
    ];
    const reasons = [
      { route: 'byok-key', provider_id: 'moonshotai', reason: 'unreadable-credential' },
      { route: 'byok-key', provider_id: 'anthropic', reason: 'unreadable-credential' },
    ];

    test('fails as unreadable and records the refusal when falling back is off', async () => {
      const routed = await run({ fallback: false, keys });

      expect(routed.result).toEqual({ kind: 'byok-key-unreadable' });
      expect(fallbackSteps(routed)).toEqual([
        { step: 'kilo-credits-fallback', outcome: 'refused', reasons },
      ]);
    });

    test('takes Kilo’s route when falling back is on', async () => {
      const routed = await run({ fallback: true, keys });

      await expectKiloOnly(routed);
      expect(fallbackSteps(routed)).toEqual([
        { step: 'kilo-credits-fallback', outcome: 'fell-back', reasons },
      ]);
    });

    test.each([false, true])(
      'the next key serves when the first is unreadable (falling back %s)',
      async fallback => {
        const routed = await run({
          fallback,
          keys: [{ ...keys[0] }, { providerId: 'anthropic', priority: 1 }],
        });

        expectProviderResult(routed.result);
        expect((await routed.result.routes[0]())?.userByok?.[0]?.providerId).toBe('anthropic');
        expect(fallbackSteps(routed)).toEqual([]);
      }
    );
  });

  describe('a key whose route cannot be resolved', () => {
    const keys: KeyFixture[] = [{ providerId: 'moonshotai', throws: true }];

    test('surfaces the failure when falling back is off', async () => {
      await expect(run({ fallback: false, keys })).rejects.toThrow('no encryption envelope');
    });

    test('takes Kilo’s route when falling back is on, naming the key as unusable', async () => {
      const routed = await run({ fallback: true, keys });

      await expectKiloOnly(routed);
      expect(fallbackSteps(routed)).toEqual([
        {
          step: 'kilo-credits-fallback',
          outcome: 'fell-back',
          reasons: [
            { route: 'byok-key', provider_id: 'moonshotai', reason: 'unusable-credential' },
          ],
        },
      ]);
    });
  });
});

describe('a disabled key', () => {
  const candidateOf = ({ decision }: Routed) =>
    decision.byok_candidates.map(({ provider_id, outcome, reason }) => ({
      provider_id,
      outcome,
      reason,
    }));

  describe('a key outside catalog mode', () => {
    beforeEach(() => {
      jest
        .mocked(findDirectByokCatalogModels)
        .mockResolvedValue([catalogModel('synthetic', ['chat_completions'])]);
    });

    test.each([false, true])(
      'is an ordinary Kilo request, neither refused nor a fallback (falling back %s)',
      async fallback => {
        const routed = await run({
          fallback,
          keys: [{ providerId: 'synthetic', catalogMode: false, isEnabled: false }],
        });

        await expectKiloOnly(routed);
        expect(fallbackSteps(routed)).toEqual([]);
        expect(candidateOf(routed)).toEqual([
          { provider_id: 'synthetic', outcome: 'skipped', reason: 'not-catalog-mode' },
        ]);
      }
    );

    test.each([false, true])(
      'does not stop a later key from serving (falling back %s)',
      async fallback => {
        const routed = await run({
          fallback,
          keys: [
            { providerId: 'synthetic', catalogMode: false, isEnabled: false, priority: 0 },
            { providerId: 'moonshotai', priority: 1 },
          ],
        });

        expectProviderResult(routed.result);
        expect((await routed.result.routes[0]())?.userByok?.[0]?.providerId).toBe('moonshotai');
      }
    );

    test.each([false, true])(
      'in catalog mode is an ordinary Kilo request too, recorded as disabled (falling back %s)',
      async fallback => {
        const routed = await run({
          fallback,
          keys: [{ providerId: 'synthetic', catalogMode: true, isEnabled: false }],
        });

        await expectKiloOnly(routed);
        expect(fallbackSteps(routed)).toEqual([]);
        expect(candidateOf(routed)).toEqual([
          { provider_id: 'synthetic', outcome: 'skipped', reason: 'disabled' },
        ]);
      }
    );
  });

  describe.each(['openrouter', 'vercel-ai-gateway'] as const)('a %s key', providerId => {
    test.each([false, true])(
      'is an ordinary Kilo request when its gateway does not offer the model (falling back %s)',
      async fallback => {
        jest.mocked(getModelGatewayUserByokProviders).mockResolvedValue([]);

        const routed = await run({ fallback, keys: [{ providerId, isEnabled: false }] });

        await expectKiloOnly(routed);
        expect(fallbackSteps(routed)).toEqual([]);
        expect(candidateOf(routed)).toEqual([
          { provider_id: providerId, outcome: 'skipped', reason: 'model-unavailable' },
        ]);
      }
    );

    test.each([false, true])(
      'is an ordinary Kilo request too, recorded as disabled, when its gateway offers the model (falling back %s)',
      async fallback => {
        jest
          .mocked(getModelGatewayUserByokProviders)
          .mockResolvedValue(['vercel-ai-gateway', 'openrouter']);

        const routed = await run({ fallback, keys: [{ providerId, isEnabled: false }] });

        await expectKiloOnly(routed);
        expect(fallbackSteps(routed)).toEqual([]);
        expect(candidateOf(routed)).toEqual([
          { provider_id: providerId, outcome: 'skipped', reason: 'disabled' },
        ]);
      }
    );
  });

  test.each([false, true])(
    'a disabled Vercel AI Gateway key is disabled, not provider-settings, when settings exclude Vercel (falling back %s)',
    async fallback => {
      jest
        .mocked(getModelGatewayUserByokProviders)
        .mockResolvedValue(['vercel-ai-gateway', 'openrouter']);
      jest.mocked(canRouteToVercel).mockResolvedValue(false);

      const routed = await run({
        fallback,
        keys: [{ providerId: 'vercel-ai-gateway', isEnabled: false }],
      });

      await expectKiloOnly(routed);
      expect(fallbackSteps(routed)).toEqual([]);
      expect(candidateOf(routed)).toEqual([
        { provider_id: 'vercel-ai-gateway', outcome: 'skipped', reason: 'disabled' },
      ]);
    }
  );

  test('a disabled key does not hide another key whose provider settings keep it from serving', async () => {
    jest
      .mocked(getModelGatewayUserByokProviders)
      .mockResolvedValue(['vercel-ai-gateway', 'openrouter']);
    jest.mocked(canRouteToVercel).mockResolvedValue(false);
    const keys: KeyFixture[] = [
      { providerId: 'openrouter', isEnabled: false, priority: 0 },
      { providerId: 'vercel-ai-gateway', priority: 1 },
    ];

    const off = await run({ fallback: false, keys });
    expect(off.result).toEqual(
      refused({ route: 'byok-key', provider_id: 'vercel-ai-gateway', reason: 'provider-settings' })
    );
    expect(fallbackSteps(off)).toEqual([
      {
        step: 'kilo-credits-fallback',
        outcome: 'refused',
        reasons: [
          { route: 'byok-key', provider_id: 'vercel-ai-gateway', reason: 'provider-settings' },
        ],
      },
    ]);

    const on = await run({ fallback: true, keys });
    await expectKiloOnly(on);
    expect(fallbackSteps(on)).toEqual([
      {
        step: 'kilo-credits-fallback',
        outcome: 'fell-back',
        reasons: [
          { route: 'byok-key', provider_id: 'vercel-ai-gateway', reason: 'provider-settings' },
        ],
      },
    ]);
  });

  test.each([false, true])(
    'a disabled key whose gateway does not offer the model yields to an enabled key of another gateway (falling back %s)',
    async fallback => {
      jest.mocked(getModelGatewayUserByokProviders).mockResolvedValue(['openrouter']);

      const routed = await run({
        fallback,
        keys: [
          { providerId: 'vercel-ai-gateway', isEnabled: false, priority: 0 },
          { providerId: 'openrouter', priority: 1 },
        ],
      });

      expectProviderResult(routed.result);
      expect((await routed.result.routes[0]())?.userByok?.[0]?.providerId).toBe('openrouter');
      expect(fallbackSteps(routed)).toEqual([]);
    }
  );
});

describe('a provider model id with a key that cannot serve', () => {
  beforeEach(() => {
    jest.mocked(getDirectByokModel).mockResolvedValue({
      provider: catalogModel('synthetic', ['chat_completions']).provider,
      model: {
        id: 'hf:moonshotai/Kimi-K2.6',
        name: 'Kimi',
        context_length: 1,
        max_completion_tokens: 1,
      },
    });
  });

  test.each([false, true])(
    'is an ordinary Kilo request when the key is disabled (falling back %s)',
    async fallback => {
      const routed = await run({
        fallback,
        requestedModel: DIRECT_MODEL,
        keys: [{ providerId: 'synthetic', isEnabled: false }],
      });

      await expectKiloOnly(routed);
      expect(routed.decision.steps).toContainEqual({
        step: 'direct-byok-model',
        outcome: 'skipped',
        provider_id: 'synthetic',
        reason: 'disabled',
      });
      expect(fallbackSteps(routed)).toEqual([]);
    }
  );

  describe.each([
    { setting: false, autoModel: false },
    { setting: true, autoModel: false },
    { setting: false, autoModel: true },
    { setting: true, autoModel: true },
  ])(
    'when the key is unreadable (setting $setting, auto model $autoModel)',
    ({ setting, autoModel }) => {
      test('is refused as unreadable for a provider model id, never falling back to Kilo', async () => {
        const routed = await run({
          fallback: setting,
          autoModel,
          requestedModel: DIRECT_MODEL,
          keys: [{ providerId: 'synthetic', unreadable: true }],
        });

        expect(routed.result).toEqual({ kind: 'byok-key-unreadable', providerModelId: true });
        expect(routed.decision.steps).toContainEqual({
          step: 'direct-byok-model',
          outcome: 'rejected',
          provider_id: 'synthetic',
          reason: 'unreadable-credential',
        });
        expect(fallbackSteps(routed)).toEqual([]);
        expect(routed.decision.steps.filter(step => step.step === 'kilo')).toEqual([]);
        expect(routed.decision.result).toEqual({ kind: 'byok-key-unreadable' });
      });
    }
  );

  test.each([false, true])(
    'serves a provider model id with a readable key without appending Kilo’s route (falling back %s)',
    async fallback => {
      const routed = await run({
        fallback,
        autoModel: true,
        requestedModel: DIRECT_MODEL,
        keys: [{ providerId: 'synthetic' }],
      });

      const routes = await resolvedRoutes(routed.result);
      expect(routes).toHaveLength(1);
      expect(routes[0]?.kiloCreditsFallback).toBeUndefined();
    }
  );

  test.each([false, true])(
    'is unaffected when no key exists, and never gets Kilo’s route appended when served (falling back %s)',
    async fallback => {
      const withoutKey = await run({ fallback, requestedModel: DIRECT_MODEL, keys: [] });
      await expectKiloOnly(withoutKey);
      expect(fallbackSteps(withoutKey)).toEqual([]);

      const served = await run({
        fallback,
        requestedModel: DIRECT_MODEL,
        keys: [{ providerId: 'synthetic' }],
      });
      const routes = await resolvedRoutes(served.result);
      expect(routes).toHaveLength(1);
      expect(routes[0]?.userByok).toEqual([
        { providerId: 'synthetic', decryptedAPIKey: 'synthetic-secret' },
      ]);
    }
  );
});

describe('the ChatGPT connection', () => {
  const chatGptRoute = {
    kind: 'provider',
    provider: { ...OPENROUTER, type: 'openai-chatgpt' },
    userByok: null,
    bypassAccessCheck: false,
    skipBalanceCheck: true,
  } as const;

  test.each(['reconnect', 'not-connected', 'refresh-failed', 'connector-gone'] as const)(
    'an unservable (%s) connection is refused when falling back is off',
    async reason => {
      jest.mocked(checkOpenAiChatGptByok).mockResolvedValue({ kind: 'unservable', reason });

      const routed = await run({ fallback: false, api: 'responses' });

      expect(routed.result).toEqual(refused({ route: 'chatgpt', reason }));
      expect(routed.decision.steps).toContainEqual({ step: 'chatgpt', outcome: 'skipped', reason });
      expect(fallbackSteps(routed)).toEqual([
        {
          step: 'kilo-credits-fallback',
          outcome: 'refused',
          reasons: [{ route: 'chatgpt', reason }],
        },
      ]);
    }
  );

  test.each(['reconnect', 'not-connected', 'refresh-failed', 'connector-gone'] as const)(
    'an unservable (%s) connection takes Kilo’s route when falling back is on',
    async reason => {
      jest.mocked(checkOpenAiChatGptByok).mockResolvedValue({ kind: 'unservable', reason });

      const routed = await run({ fallback: true, api: 'responses' });

      await expectKiloOnly(routed);
      expect(fallbackSteps(routed)).toEqual([
        {
          step: 'kilo-credits-fallback',
          outcome: 'fell-back',
          reasons: [{ route: 'chatgpt', reason }],
        },
      ]);
      expect(routed.decision.steps.at(-1)).toMatchObject({ step: 'kilo', outcome: 'selected' });
    }
  );

  test.each([false, true])(
    'a connection the owner turned off is an ordinary Kilo request (falling back %s)',
    async fallback => {
      jest
        .mocked(checkOpenAiChatGptByok)
        .mockResolvedValue({ kind: 'unservable', reason: 'disabled' });

      const routed = await run({ fallback, api: 'responses' });

      await expectKiloOnly(routed);
      expect(routed.decision.steps).toContainEqual({
        step: 'chatgpt',
        outcome: 'skipped',
        reason: 'disabled',
      });
      expect(fallbackSteps(routed)).toEqual([]);
      expect(routed.decision.result).toMatchObject({ route: 'kilo', payer: 'kilo' });
    }
  );

  test('a connection the owner turned off does not hide a key whose provider settings keep it from serving', async () => {
    jest
      .mocked(checkOpenAiChatGptByok)
      .mockResolvedValue({ kind: 'unservable', reason: 'disabled' });
    jest
      .mocked(getModelGatewayUserByokProviders)
      .mockResolvedValue(['vercel-ai-gateway', 'openrouter']);
    jest.mocked(canRouteToVercel).mockResolvedValue(false);
    const keys: KeyFixture[] = [{ providerId: 'vercel-ai-gateway' }];
    const reasons = [
      { route: 'byok-key', provider_id: 'vercel-ai-gateway', reason: 'provider-settings' },
    ];

    const off = await run({ fallback: false, api: 'responses', keys });
    expect(off.result).toEqual(refused(...reasons));
    expect(fallbackSteps(off)).toEqual([
      { step: 'kilo-credits-fallback', outcome: 'refused', reasons },
    ]);

    const on = await run({ fallback: true, api: 'responses', keys });
    await expectKiloOnly(on);
    expect(fallbackSteps(on)).toEqual([
      { step: 'kilo-credits-fallback', outcome: 'fell-back', reasons },
    ]);
  });

  test('a failing connection is refused alone next to a key the owner turned off', async () => {
    jest
      .mocked(checkOpenAiChatGptByok)
      .mockResolvedValue({ kind: 'unservable', reason: 'refresh-failed' });
    const keys: KeyFixture[] = [{ providerId: 'moonshotai', isEnabled: false }];

    const off = await run({ fallback: false, api: 'responses', keys });
    expect(off.result).toEqual(refused({ route: 'chatgpt', reason: 'refresh-failed' }));
  });

  test('an unreadable connection fails as unreadable when falling back is off', async () => {
    jest.mocked(checkOpenAiChatGptByok).mockResolvedValue({ kind: 'unreadable' });

    const routed = await run({ fallback: false, api: 'responses' });

    expect(routed.result).toEqual({ kind: 'chatgpt-connection-unreadable' });
    expect(fallbackSteps(routed)).toEqual([
      {
        step: 'kilo-credits-fallback',
        outcome: 'refused',
        reasons: [{ route: 'chatgpt', reason: 'unreadable-credential' }],
      },
    ]);
  });

  test('an unreadable connection takes Kilo’s route when falling back is on', async () => {
    jest.mocked(checkOpenAiChatGptByok).mockResolvedValue({ kind: 'unreadable' });

    const routed = await run({ fallback: true, api: 'responses' });

    await expectKiloOnly(routed);
    expect(fallbackSteps(routed)).toEqual([
      {
        step: 'kilo-credits-fallback',
        outcome: 'fell-back',
        reasons: [{ route: 'chatgpt', reason: 'unreadable-credential' }],
      },
    ]);
  });

  test.each([false, true])(
    'a connection that cannot serve yields to a later key (falling back %s)',
    async fallback => {
      jest
        .mocked(checkOpenAiChatGptByok)
        .mockResolvedValue({ kind: 'unservable', reason: 'disabled' });

      const routed = await run({
        fallback,
        api: 'responses',
        keys: [{ providerId: 'moonshotai' }],
      });

      expectProviderResult(routed.result);
      expect((await routed.result.routes[0]())?.userByok?.[0]?.providerId).toBe('moonshotai');
      expect(routed.result.routes).toHaveLength(fallback ? 2 : 1);
      expect(fallbackSteps(routed)).toEqual([]);
    }
  );

  test.each([false, true])(
    'no connection at all is an ordinary Kilo request that the setting does not touch (falling back %s)',
    async fallback => {
      jest.mocked(checkOpenAiChatGptByok).mockResolvedValue(null);

      const routed = await run({ fallback, api: 'responses' });

      await expectKiloOnly(routed);
      expect(routed.decision.steps).toContainEqual({
        step: 'chatgpt',
        outcome: 'skipped',
        reason: 'unavailable',
      });
      expect(fallbackSteps(routed)).toEqual([]);
    }
  );

  test('a serving connection gets Kilo’s route as its last failover route only when falling back is on', async () => {
    jest.mocked(checkOpenAiChatGptByok).mockResolvedValue(chatGptRoute);

    const off = await run({ fallback: false, api: 'responses' });
    const offRoutes = await resolvedRoutes(off.result);
    expect(offRoutes).toHaveLength(1);
    expect(offRoutes[0]?.provider.type).toBe('openai-chatgpt');

    const on = await run({ fallback: true, api: 'responses' });
    const onRoutes = await resolvedRoutes(on.result);
    expect(onRoutes).toHaveLength(2);
    expect(onRoutes[0]?.provider.type).toBe('openai-chatgpt');
    expect(onRoutes[0]?.kiloCreditsFallback).toBeUndefined();
    expect(onRoutes[1]).toMatchObject({
      provider: { type: 'vercel' },
      userByok: null,
      kiloCreditsFallback: true,
      bypassAccessCheck: false,
    });
    expect(fallbackSteps(on)).toEqual([]);
  });
});

describe('Claude billing', () => {
  const claudeProvider = {
    kind: 'provider',
    provider: { ...OPENROUTER, type: 'claude-billing' },
    userByok: null,
    skipBalanceCheck: true,
  } as const;

  test('an unavailable link fails readably when falling back is off', async () => {
    jest
      .mocked(checkClaudeBilling)
      .mockResolvedValue({ kind: 'unavailable', message: 'Cannot bill', retryable: true });

    const routed = await run({ fallback: false });

    expect(routed.result).toEqual({
      kind: 'claude-billing-unavailable',
      message: 'Cannot bill',
      retryable: true,
    });
    expect(routed.decision.steps).toContainEqual({
      step: 'claude-billing',
      outcome: 'rejected',
      reason: 'unavailable',
    });
    expect(fallbackSteps(routed)).toEqual([
      {
        step: 'kilo-credits-fallback',
        outcome: 'refused',
        reasons: [{ route: 'claude-billing', reason: 'unavailable' }],
      },
    ]);
  });

  test('a retryable operator failure takes Kilo’s route when falling back is on, and fails retryably when off', async () => {
    jest
      .mocked(checkClaudeBilling)
      .mockResolvedValue({ kind: 'unavailable', message: 'Operator unavailable', retryable: true });

    const off = await run({ fallback: false });
    expect(off.result).toEqual({
      kind: 'claude-billing-unavailable',
      message: 'Operator unavailable',
      retryable: true,
    });

    const on = await run({ fallback: true });
    await expectKiloOnly(on);
    expect(fallbackSteps(on)).toEqual([
      {
        step: 'kilo-credits-fallback',
        outcome: 'fell-back',
        reasons: [{ route: 'claude-billing', reason: 'unavailable' }],
      },
    ]);
  });

  test('a link that must be reconnected fails readably when falling back is off', async () => {
    jest.mocked(checkClaudeBilling).mockResolvedValue({ kind: 'reconnect', message: 'Reconnect' });

    const routed = await run({ fallback: false });

    expect(routed.result).toEqual({ kind: 'claude-billing-reconnect', message: 'Reconnect' });
    expect(fallbackSteps(routed)).toEqual([
      {
        step: 'kilo-credits-fallback',
        outcome: 'refused',
        reasons: [{ route: 'claude-billing', reason: 'reconnect' }],
      },
    ]);
  });

  test.each(['unavailable', 'reconnect'] as const)(
    'a %s link takes Kilo’s route when falling back is on',
    async kind => {
      jest.mocked(checkClaudeBilling).mockResolvedValue({ kind, message: 'No' });

      const routed = await run({ fallback: true });

      await expectKiloOnly(routed);
      expect(fallbackSteps(routed)).toEqual([
        {
          step: 'kilo-credits-fallback',
          outcome: 'fell-back',
          reasons: [{ route: 'claude-billing', reason: kind }],
        },
      ]);
    }
  );

  test('a link that cannot bill lets a serving key take the request when falling back is on', async () => {
    jest.mocked(checkClaudeBilling).mockResolvedValue({ kind: 'unavailable', message: 'No' });

    const routed = await run({ fallback: true, keys: [{ providerId: 'moonshotai' }] });

    expectProviderResult(routed.result);
    expect((await routed.result.routes[0]())?.userByok?.[0]?.providerId).toBe('moonshotai');
    expect(routed.result.routes).toHaveLength(2);
  });

  test.each([false, true])(
    'a link that is pending or removed is not BYOK and is unaffected (falling back %s)',
    async fallback => {
      jest.mocked(checkClaudeBilling).mockResolvedValue(null);

      const routed = await run({ fallback });

      await expectKiloOnly(routed);
      expect(fallbackSteps(routed)).toEqual([]);
    }
  );

  test('a serving link gets Kilo’s route as its last failover route only when falling back is on', async () => {
    jest.mocked(checkClaudeBilling).mockResolvedValue(claudeProvider);

    const off = await resolvedRoutes((await run({ fallback: false })).result);
    expect(off).toHaveLength(1);
    expect(off[0]?.provider.type).toBe('claude-billing');
    expect(off[0]?.skipBalanceCheck).toBe(true);

    const on = await resolvedRoutes((await run({ fallback: true })).result);
    expect(on).toHaveLength(2);
    expect(on[0]?.skipBalanceCheck).toBe(true);
    expect(on[1]).toMatchObject({
      userByok: null,
      kiloCreditsFallback: true,
      bypassAccessCheck: false,
    });
    expect(on[1]?.skipBalanceCheck).toBeUndefined();
  });
});

describe('the Kilo route appended after BYOK routes', () => {
  const twoKeys: KeyFixture[] = [
    { providerId: 'moonshotai', priority: 0 },
    { providerId: 'anthropic', priority: 1 },
  ];

  test('fails over between the keys only, never to Kilo, when falling back is off', async () => {
    const { result } = await run({ fallback: false, keys: twoKeys });

    const routes = await resolvedRoutes(result);
    expect(routes.map(route => route?.userByok?.[0]?.providerId)).toEqual([
      'moonshotai',
      'anthropic',
    ]);
    expect(routes.some(route => route?.kiloCreditsFallback)).toBe(false);
  });

  test.each([
    { vercel: true, type: 'vercel' },
    { vercel: false, type: 'openrouter' },
  ])('ends with Kilo’s $type route when falling back is on', async ({ vercel, type }) => {
    jest.mocked(shouldRouteToVercel).mockResolvedValue(vercel);

    const { result } = await run({ fallback: true, keys: twoKeys });

    const routes = await resolvedRoutes(result);
    expect(routes).toHaveLength(3);
    expect(routes.slice(0, 2).map(route => route?.userByok?.[0]?.providerId)).toEqual([
      'moonshotai',
      'anthropic',
    ]);
    const last = routes.at(-1);
    expect(last?.provider.type).toBe(type);
    expect(last?.userByok).toBeNull();
    expect(last?.kiloCreditsFallback).toBe(true);
    expect(last?.bypassAccessCheck).toBe(false);
    expect(last?.isFree).toBe(false);
    expect(routes.slice(0, 2).some(route => route?.kiloCreditsFallback)).toBe(false);
  });

  test('is appended after a catalog key and a gateway key too', async () => {
    jest
      .mocked(findDirectByokCatalogModels)
      .mockResolvedValue([catalogModel('synthetic', ['chat_completions'])]);
    for (const keys of [
      [{ providerId: 'synthetic' as const, catalogMode: true }],
      [{ providerId: 'openrouter' as const }],
    ]) {
      const { result } = await run({ fallback: true, keys });

      const routes = await resolvedRoutes(result);
      expect(routes).toHaveLength(2);
      expect(routes[0]?.userByok?.[0]?.providerId).toBe(keys[0].providerId);
      expect(routes[1]).toMatchObject({ userByok: null, kiloCreditsFallback: true });
    }
  });

  test('is never decrypted or resolved until failover reaches it', async () => {
    const decrypt = jest.fn(async (providerId: UserByokProviderId) => ({
      kind: 'decrypted' as const,
      credential: { providerId, decryptedAPIKey: `${providerId}-secret` },
    }));
    const result = await getProvider(
      getProviderInput({
        requestedModel: MODEL,
        request: request('chat_completions'),
        user: await insertTestUser(),
        organizationId: undefined,
        byokKiloCreditsFallback: true,
        loadStoredByokKeys: async () => ({ ...storedKeys(twoKeys), decrypt }),
      })
    );

    expectProviderResult(result);
    await result.routes[0]();
    expect(decrypt.mock.calls).toEqual([['moonshotai']]);
  });

  test('is not appended to Kilo’s own route', async () => {
    const routed = await run({ fallback: true, keys: [] });

    await expectKiloOnly(routed);
  });
});

describe('a request that names an auto model', () => {
  const providerSettings = [
    { route: 'byok-key', provider_id: 'vercel-ai-gateway', reason: 'provider-settings' },
  ];

  function excludeVercel() {
    jest
      .mocked(getModelGatewayUserByokProviders)
      .mockResolvedValue(['vercel-ai-gateway', 'openrouter']);
    jest.mocked(canRouteToVercel).mockResolvedValue(false);
    jest.mocked(shouldRouteToVercel).mockResolvedValue(false);
  }

  test('falls back for a key that cannot serve although the owner’s setting is off, and records why', async () => {
    excludeVercel();
    const keys = [{ providerId: 'vercel-ai-gateway' as const }];

    const direct = await run({ fallback: false, keys });
    expect(direct.result).toEqual(refused(...providerSettings));

    const auto = await run({ fallback: false, keys, autoModel: true });
    await expectKiloOnly(auto);
    expect(fallbackSteps(auto)).toEqual([
      { step: 'kilo-credits-fallback', outcome: 'fell-back', reasons: providerSettings },
    ]);
    expect(auto.decision.steps.slice(-2)).toEqual([
      expect.objectContaining({ step: 'kilo-credits-fallback' }),
      expect.objectContaining({ step: 'kilo', outcome: 'selected' }),
    ]);
    expect(auto.decision.byok_kilo_credits_fallback).toBe(true);
    expect(auto.decision.byok_kilo_credits_fallback_source).toBe('auto-model');
    expect(auto.decision.result).toMatchObject({ route: 'kilo', payer: 'kilo' });
  });

  test.each([
    ['every serving key unreadable', [{ providerId: 'moonshotai' as const, unreadable: true }]],
    ['a key whose resolution throws', [{ providerId: 'moonshotai' as const, throws: true }]],
  ])('falls back with %s', async (_label, keys) => {
    const auto = await run({ fallback: false, keys, autoModel: true });

    await expectKiloOnly(auto);
    expect(fallbackSteps(auto)).toHaveLength(1);
    expect(fallbackSteps(auto)[0]).toMatchObject({ outcome: 'fell-back' });
  });

  test('falls back for a key that serves the model only over another API', async () => {
    jest
      .mocked(findDirectByokCatalogModels)
      .mockResolvedValue([catalogModel('synthetic', ['chat_completions'])]);
    const keys = [{ providerId: 'synthetic' as const, catalogMode: true }];

    const direct = await run({ fallback: false, api: 'responses', keys });
    expect(direct.result).toMatchObject({ kind: 'direct-byok-unsupported-api-kind' });

    const auto = await run({ fallback: false, api: 'responses', keys, autoModel: true });
    await expectKiloOnly(auto);
    expect(fallbackSteps(auto)).toEqual([
      {
        step: 'kilo-credits-fallback',
        outcome: 'fell-back',
        reasons: [{ route: 'byok-key', provider_id: 'synthetic', reason: 'unsupported-api-kind' }],
      },
    ]);
  });

  test.each([
    ['not-connected', { kind: 'unservable', reason: 'not-connected' }],
    ['reconnect', { kind: 'unservable', reason: 'reconnect' }],
    ['unreadable', { kind: 'unreadable' }],
  ] as const)('falls back for a ChatGPT connection that is %s', async (_label, chatGpt) => {
    jest.mocked(checkOpenAiChatGptByok).mockResolvedValue(chatGpt);

    const direct = await run({ fallback: false, api: 'responses' });
    expect(direct.result.kind).not.toBe('provider');

    const auto = await run({ fallback: false, api: 'responses', autoModel: true });
    await expectKiloOnly(auto);
    expect(fallbackSteps(auto)).toHaveLength(1);
    expect(fallbackSteps(auto)[0]).toMatchObject({ outcome: 'fell-back' });
  });

  test.each(['unavailable', 'reconnect'] as const)(
    'falls back for a Claude link that is %s',
    async kind => {
      jest.mocked(checkClaudeBilling).mockResolvedValue({ kind, message: 'No' });

      expect((await run({ fallback: false })).result.kind).not.toBe('provider');

      const auto = await run({ fallback: false, autoModel: true });
      await expectKiloOnly(auto);
      expect(fallbackSteps(auto)).toEqual([
        {
          step: 'kilo-credits-fallback',
          outcome: 'fell-back',
          reasons: [{ route: 'claude-billing', reason: kind }],
        },
      ]);
    }
  );

  test('appends Kilo’s route to every serving BYOK route, only for an auto model', async () => {
    const twoKeys: KeyFixture[] = [
      { providerId: 'moonshotai', priority: 0 },
      { providerId: 'anthropic', priority: 1 },
    ];
    const direct = await resolvedRoutes((await run({ fallback: false, keys: twoKeys })).result);
    expect(direct).toHaveLength(2);

    const auto = await resolvedRoutes(
      (await run({ fallback: false, keys: twoKeys, autoModel: true })).result
    );
    expect(auto).toHaveLength(3);
    expect(auto.at(-1)).toMatchObject({
      userByok: null,
      kiloCreditsFallback: true,
      bypassAccessCheck: false,
    });
    expect(auto.slice(0, 2).some(route => route?.kiloCreditsFallback)).toBe(false);

    jest.mocked(checkOpenAiChatGptByok).mockResolvedValue({
      kind: 'provider',
      provider: { ...OPENROUTER, type: 'openai-chatgpt' },
      userByok: null,
      bypassAccessCheck: false,
      skipBalanceCheck: true,
    });
    const chatGpt = await resolvedRoutes(
      (await run({ fallback: false, api: 'responses', autoModel: true })).result
    );
    expect(chatGpt.map(route => route?.provider.type)).toEqual([
      'openai-chatgpt',
      expect.stringMatching(/^(vercel|openrouter)$/),
    ]);
    expect(chatGpt[1]?.kiloCreditsFallback).toBe(true);
  });

  test.each([false, true])(
    'does not change a request without BYOK trouble (falling back %s)',
    async fallback => {
      const noKeys = await run({ fallback, autoModel: true });
      await expectKiloOnly(noKeys);
      expect(fallbackSteps(noKeys)).toEqual([]);

      const disabled = await run({
        fallback,
        autoModel: true,
        keys: [{ providerId: 'moonshotai', isEnabled: false }],
      });
      await expectKiloOnly(disabled);
      expect(fallbackSteps(disabled)).toEqual([]);
    }
  );

  test('still fails over between BYOK keys before reaching Kilo', async () => {
    const routes = await resolvedRoutes(
      (
        await run({
          fallback: false,
          autoModel: true,
          keys: [
            { providerId: 'moonshotai', priority: 0, unreadable: true },
            { providerId: 'anthropic', priority: 1 },
          ],
        })
      ).result
    );

    expect(routes[0]?.userByok?.[0]?.providerId).toBe('anthropic');
    expect(routes.at(-1)?.kiloCreditsFallback).toBe(true);
  });

  test('is ignored for an anonymous caller, who has no BYOK', async () => {
    const { decision, result } = await run({
      fallback: false,
      autoModel: true,
      user: createAnonymousContext('127.0.0.1'),
    });

    expect(result.kind).toBe('provider');
    expect(decision).not.toHaveProperty('byok_kilo_credits_fallback');
    expect(decision).not.toHaveProperty('byok_kilo_credits_fallback_source');
  });
});

describe('a delegated route with the owner’s keys behind it', () => {
  const chatGptRoute = {
    kind: 'provider',
    provider: { ...OPENROUTER, type: 'openai-chatgpt' },
    userByok: null,
    bypassAccessCheck: false,
    skipBalanceCheck: true,
  } as const;
  const claudeRoute = {
    kind: 'provider',
    provider: { ...OPENROUTER, type: 'claude-billing' },
    userByok: null,
    skipBalanceCheck: true,
  } as const;

  const fallbackModes = [
    { label: 'the setting on', fallback: true, autoModel: false },
    { label: 'an auto model with the setting off', fallback: false, autoModel: true },
  ];

  describe('ChatGPT', () => {
    beforeEach(() => {
      jest.mocked(checkOpenAiChatGptByok).mockResolvedValue(chatGptRoute);
    });

    test.each(fallbackModes)(
      'is followed by the owner’s serving key, then Kilo’s route, with $label',
      async ({ fallback, autoModel }) => {
        const routed = await run({
          fallback,
          autoModel,
          api: 'responses',
          keys: [{ providerId: 'openrouter' }],
        });

        const routes = await resolvedRoutes(routed.result);
        expect(routes).toHaveLength(3);
        expect(routes[0]?.provider.type).toBe('openai-chatgpt');
        expect(routes[0]?.kiloCreditsFallback).toBeUndefined();
        expect(routes[1]).toMatchObject({
          provider: { type: 'openrouter', apiKey: 'openrouter-secret' },
          userByok: [{ providerId: 'openrouter', decryptedAPIKey: 'openrouter-secret' }],
        });
        expect(routes[1]?.kiloCreditsFallback).toBeUndefined();
        expect(routes[2]).toMatchObject({
          provider: { type: 'vercel' },
          userByok: null,
          kiloCreditsFallback: true,
          bypassAccessCheck: false,
        });
        expect(routed.decision.result).toMatchObject({
          route: 'chatgpt',
          payer: 'chatgpt-subscription',
        });
      }
    );

    test('has no failover route at all when the setting is off', async () => {
      const routed = await run({
        fallback: false,
        api: 'responses',
        keys: [{ providerId: 'openrouter' }],
      });

      const routes = await resolvedRoutes(routed.result);
      expect(routes).toHaveLength(1);
      expect(routes[0]?.provider.type).toBe('openai-chatgpt');
    });

    test('lists the serving keys in plan order, skipping those that cannot serve', async () => {
      jest
        .mocked(getModelGatewayUserByokProviders)
        .mockResolvedValue(['vercel-ai-gateway', 'openrouter']);
      jest.mocked(canRouteToVercel).mockResolvedValue(false);
      jest.mocked(shouldRouteToVercel).mockResolvedValue(false);

      const routed = await run({
        fallback: true,
        api: 'responses',
        keys: [
          { providerId: 'vercel-ai-gateway', priority: 0 },
          { providerId: 'anthropic', priority: 1, isEnabled: false },
          { providerId: 'moonshotai', priority: 2 },
          { providerId: 'openrouter', priority: 3 },
        ],
      });

      const routes = await resolvedRoutes(routed.result);
      expect(routes.map(route => route?.userByok?.[0]?.providerId ?? 'kilo')).toEqual([
        'kilo',
        'moonshotai',
        'openrouter',
        'kilo',
      ]);
      expect(routes[0]?.provider.type).toBe('openai-chatgpt');
      expect(routes[3]?.kiloCreditsFallback).toBe(true);
      expect(routes[3]?.provider.type).toBe('openrouter');
    });

    test('is followed by Kilo’s route alone without any key', async () => {
      const routed = await run({ fallback: true, api: 'responses' });

      const routes = await resolvedRoutes(routed.result);
      expect(routes).toHaveLength(2);
      expect(routes[0]?.provider.type).toBe('openai-chatgpt');
      expect(routes[1]).toMatchObject({ userByok: null, kiloCreditsFallback: true });
    });

    test('resolves a failover key only when failover reaches it', async () => {
      const decrypt = jest.fn(async (providerId: UserByokProviderId) => ({
        kind: 'decrypted' as const,
        credential: { providerId, decryptedAPIKey: `${providerId}-secret` },
      }));
      const result = await getProvider(
        getProviderInput({
          requestedModel: MODEL,
          request: request('responses'),
          user: await insertTestUser(),
          organizationId: undefined,
          byokKiloCreditsFallback: true,
          loadStoredByokKeys: async () => ({
            ...storedKeys([{ providerId: 'openrouter' }]),
            decrypt,
          }),
        })
      );

      expectProviderResult(result);
      await result.routes[0]();
      expect(decrypt).not.toHaveBeenCalled();
      await result.routes[1]?.();
      expect(decrypt.mock.calls).toEqual([['openrouter']]);
    });

    test('lists an unreadable failover key as a route that cannot serve', async () => {
      const routed = await run({
        fallback: true,
        api: 'responses',
        keys: [{ providerId: 'openrouter', unreadable: true }],
      });

      expectProviderResult(routed.result);
      expect(routed.result.routes).toHaveLength(3);
      expect(await routed.result.routes[1]?.()).toBeNull();
      expect((await routed.result.routes[2]?.())?.kiloCreditsFallback).toBe(true);
    });
  });

  describe('Claude billing', () => {
    beforeEach(() => {
      jest.mocked(checkClaudeBilling).mockResolvedValue(claudeRoute);
    });

    test.each(fallbackModes)(
      'is followed by the owner’s serving key, then Kilo’s route, with $label',
      async ({ fallback, autoModel }) => {
        const routed = await run({
          fallback,
          autoModel,
          keys: [{ providerId: 'anthropic' }],
        });

        const routes = await resolvedRoutes(routed.result);
        expect(routes).toHaveLength(3);
        expect(routes[0]).toMatchObject({ provider: { type: 'claude-billing' }, userByok: null });
        expect(routes[0]?.skipBalanceCheck).toBe(true);
        expect(routes[1]).toMatchObject({
          provider: { type: 'vercel' },
          userByok: [{ providerId: 'anthropic', decryptedAPIKey: 'anthropic-secret' }],
        });
        expect(routes[1]?.skipBalanceCheck).toBeUndefined();
        expect(routes[2]).toMatchObject({
          userByok: null,
          kiloCreditsFallback: true,
          bypassAccessCheck: false,
        });
        expect(routes[2]?.skipBalanceCheck).toBeUndefined();
        expect(routed.decision.result).toMatchObject({
          route: 'claude-billing',
          payer: 'customer-claude-organization',
        });
        expect(routed.decision.byok_candidates.map(candidate => candidate.provider_id)).toEqual([
          'anthropic',
        ]);
      }
    );

    test('has no failover route, and plans no keys, when the setting is off', async () => {
      const routed = await run({ fallback: false, keys: [{ providerId: 'anthropic' }] });

      const routes = await resolvedRoutes(routed.result);
      expect(routes).toHaveLength(1);
      expect(routes[0]?.provider.type).toBe('claude-billing');
      expect(routed.decision.byok_candidates).toEqual([]);
    });

    test.each(fallbackModes)(
      'is followed by Kilo’s route alone without any key, with $label',
      async ({ fallback, autoModel }) => {
        const routed = await run({ fallback, autoModel });

        const routes = await resolvedRoutes(routed.result);
        expect(routes).toHaveLength(2);
        expect(routes[0]?.provider.type).toBe('claude-billing');
        expect(routes[1]).toMatchObject({ userByok: null, kiloCreditsFallback: true });
      }
    );

    test('lists the serving keys in plan order, skipping disabled keys', async () => {
      const routed = await run({
        fallback: true,
        keys: [
          { providerId: 'moonshotai', priority: 0, isEnabled: false },
          { providerId: 'anthropic', priority: 1 },
          { providerId: 'openrouter', priority: 2 },
        ],
      });

      const routes = await resolvedRoutes(routed.result);
      expect(routes.map(route => route?.userByok?.[0]?.providerId ?? 'none')).toEqual([
        'none',
        'anthropic',
        'openrouter',
        'none',
      ]);
      expect(routes.at(-1)?.kiloCreditsFallback).toBe(true);
    });

    test('does not start the owner’s keys before the link fails', async () => {
      const decrypt = jest.fn(async (providerId: UserByokProviderId) => ({
        kind: 'decrypted' as const,
        credential: { providerId, decryptedAPIKey: `${providerId}-secret` },
      }));
      const result = await getProvider(
        getProviderInput({
          requestedModel: MODEL,
          request: request('chat_completions'),
          user: await insertTestUser(),
          organizationId: undefined,
          byokKiloCreditsFallback: true,
          loadStoredByokKeys: async () => ({
            ...storedKeys([{ providerId: 'anthropic' }]),
            decrypt,
          }),
        })
      );

      expectProviderResult(result);
      await result.routes[0]();
      expect(decrypt).not.toHaveBeenCalled();
    });
  });
});

describe('the decision record', () => {
  test.each([false, true])('records the owner’s setting (%s)', async fallback => {
    const { decision } = await run({ fallback });

    expect(decision.byok_kilo_credits_fallback).toBe(fallback);
    expect(decision.byok_kilo_credits_fallback_source).toBe('setting');
  });

  test.each([false, true])(
    'records the setting as the source of a direct request, even with autoModel false (%s)',
    async fallback => {
      const { decision } = await run({ fallback, autoModel: false });

      expect(decision.byok_kilo_credits_fallback).toBe(fallback);
      expect(decision.byok_kilo_credits_fallback_source).toBe('setting');
    }
  );

  test.each([false, true])(
    'records an auto model as the source, with falling back allowed (setting %s)',
    async fallback => {
      const { decision } = await run({ fallback, autoModel: true });

      expect(decision.byok_kilo_credits_fallback).toBe(true);
      expect(decision.byok_kilo_credits_fallback_source).toBe('auto-model');
    }
  );

  test('records the setting for an organization request', async () => {
    const user = await insertTestUser();
    const { decision } = await run({ fallback: true, user, organizationId: crypto.randomUUID() });

    expect(decision.owner_type).toBe('organization');
    expect(decision.byok_kilo_credits_fallback).toBe(true);
  });

  test.each([false, true])(
    'omits the setting for an anonymous caller, which has no BYOK (falling back %s)',
    async fallback => {
      const { decision, result } = await run({
        fallback,
        user: createAnonymousContext('127.0.0.1'),
        keys: [{ providerId: 'moonshotai', isEnabled: false }],
      });

      expect(decision.owner_type).toBe('anonymous');
      expect(decision).not.toHaveProperty('byok_kilo_credits_fallback');
      expect(result.kind).toBe('provider');
      expect(fallbackSteps({ result, decision })).toEqual([]);
    }
  );

  test('lists the reasons of every route that could not serve, in the order routing found them', async () => {
    jest
      .mocked(checkOpenAiChatGptByok)
      .mockResolvedValue({ kind: 'unservable', reason: 'refresh-failed' });

    const routed = await run({
      fallback: true,
      api: 'responses',
      keys: [
        { providerId: 'moonshotai', priority: 0, isEnabled: false },
        { providerId: 'anthropic', priority: 1, unreadable: true },
      ],
    });

    expect(fallbackSteps(routed)).toEqual([
      {
        step: 'kilo-credits-fallback',
        outcome: 'fell-back',
        reasons: [
          { route: 'chatgpt', reason: 'refresh-failed' },
          { route: 'byok-key', provider_id: 'anthropic', reason: 'unreadable-credential' },
        ],
      },
    ]);
    expect(routed.decision.steps[0]).toEqual(NO_CUSTOM_LLM);
  });
});

describe('previewByokRouting and the Kilo-credits fallback setting', () => {
  beforeEach(() => {
    jest.mocked(getModelGatewayUserByokProviders).mockResolvedValue(['openrouter']);
  });

  async function preview(
    keys: { providerId: UserByokProviderId; isEnabled?: boolean; catalogMode?: boolean }[],
    kiloCreditsFallback: boolean,
    apiKind: GatewayChatApiKind = 'chat_completions'
  ) {
    const user = await insertTestUser();
    if (keys.length > 0) {
      await db.insert(byok_api_keys).values(
        keys.map(({ providerId, isEnabled = true, catalogMode = false }) => ({
          kilo_user_id: user.id,
          provider_id: providerId,
          encrypted_api_key_envelope: testByokEnvelope(`${providerId}-secret`),
          created_by: user.id,
          is_enabled: isEnabled,
          settings: { serve_catalog_models: catalogMode },
        }))
      );
    }
    const result = await previewByokRouting({
      fromDb: db,
      owner: { type: 'user', id: user.id },
      requestedModel: MODEL,
      apiKind,
      kiloCreditsFallback,
    });
    if (result.kind !== 'routes') throw new Error(`unexpected ${result.kind} preview`);
    const kilo = result.steps.find(
      (step): step is Extract<ByokRoutePreviewStep, { route: 'kilo' }> => step.route === 'kilo'
    );
    if (!kilo) throw new Error('the preview has no Kilo step');
    return { steps: result.steps, kilo };
  }

  test('shows a refusal instead of predicting ordinary Kilo billing for unknown coverage', async () => {
    jest.mocked(getModelInferenceUserByokProviders).mockResolvedValue(null);
    const { steps, kilo } = await preview([{ providerId: 'moonshotai' }], false);
    expect(steps[0]).toMatchObject({
      route: 'vercel-byok',
      outcome: 'skipped',
      reason: 'metadata-unavailable',
    });
    expect(kilo).toMatchObject({ outcome: 'skipped', byokFallback: 'refused' });
  });

  test('marks Kilo’s route as unable to serve generateContent when no BYOK route is configured', async () => {
    const { kilo } = await preview([], true, 'generate_content');

    expect(kilo).toMatchObject({ outcome: 'skipped', byokFallback: 'none', servesApiKind: false });
  });

  test.each([false, true])(
    'marks Kilo’s route as the ordinary one when no BYOK route is configured (falling back %s)',
    async fallback => {
      const { kilo } = await preview([], fallback);

      expect(kilo).toMatchObject({ outcome: 'used', byokFallback: 'none' });
    }
  );

  test.each([false, true])(
    'marks Kilo’s route as the ordinary one with only a key for another provider (falling back %s)',
    async fallback => {
      const { kilo } = await preview([{ providerId: 'openai', isEnabled: false }], fallback);

      expect(kilo).toMatchObject({ outcome: 'used', byokFallback: 'none' });
    }
  );

  test.each([false, true])(
    'treats a gateway key that does not offer the model as not configured (falling back %s)',
    async fallback => {
      jest.mocked(getModelGatewayUserByokProviders).mockResolvedValue([]);

      const { kilo } = await preview([{ providerId: 'openrouter' }], fallback);

      expect(kilo).toMatchObject({ outcome: 'used', byokFallback: 'none' });
    }
  );

  test.each([false, true])(
    'shows Kilo’s route as the ordinary one when the only key is disabled (falling back %s)',
    async fallback => {
      const { kilo } = await preview([{ providerId: 'moonshotai', isEnabled: false }], fallback);

      expect(kilo).toMatchObject({ outcome: 'used', byokFallback: 'none' });
    }
  );

  describe('a key whose provider settings keep it from serving', () => {
    beforeEach(() => {
      jest
        .mocked(getModelGatewayUserByokProviders)
        .mockResolvedValue(['vercel-ai-gateway', 'openrouter']);
      jest.mocked(canRouteToVercel).mockResolvedValue(false);
    });

    test('is configured: Kilo’s route is skipped and refused when falling back is off', async () => {
      const { steps, kilo } = await preview([{ providerId: 'vercel-ai-gateway' }], false);

      expect(steps.find(step => step.route === 'gateway-byok')).toMatchObject({
        reason: 'provider-settings',
      });
      expect(kilo).toMatchObject({ outcome: 'skipped', byokFallback: 'refused' });
    });

    test('is configured: Kilo’s route is used and allowed when falling back is on', async () => {
      const { kilo } = await preview([{ providerId: 'vercel-ai-gateway' }], true);

      expect(kilo).toMatchObject({ outcome: 'used', byokFallback: 'allowed' });
    });

    test.each([false, true])(
      'still counts next to a disabled key (falling back %s)',
      async fallback => {
        const { kilo } = await preview(
          [{ providerId: 'openrouter', isEnabled: false }, { providerId: 'vercel-ai-gateway' }],
          fallback
        );

        expect(kilo).toMatchObject({ byokFallback: fallback ? 'allowed' : 'refused' });
      }
    );
  });

  test('shows Kilo’s route after a serving key as skipped when off and unreached when on', async () => {
    const off = await preview([{ providerId: 'moonshotai' }], false);
    expect(off.steps.map(step => [step.route, step.outcome])).toEqual([
      ['vercel-byok', 'used'],
      ['kilo', 'skipped'],
    ]);
    expect(off.kilo.byokFallback).toBe('refused');

    const on = await preview([{ providerId: 'moonshotai' }], true);
    expect(on.steps.map(step => [step.route, step.outcome])).toEqual([
      ['vercel-byok', 'used'],
      ['kilo', 'unreached'],
    ]);
    expect(on.kilo.byokFallback).toBe('allowed');
  });

  test('marks a ChatGPT connection, which may exist, as a BYOK route', async () => {
    // The connection is personal and encrypted, so the preview cannot tell whether one exists:
    // Kilo's route serves if none does, and is refused if one does and cannot serve.
    const off = await preview([], false, 'responses');
    expect(off.steps.map(step => [step.route, step.outcome])).toEqual([
      ['chatgpt', 'conditional'],
      ['kilo', 'used'],
    ]);
    expect(off.kilo.byokFallback).toBe('refused');

    const on = await preview([], true, 'responses');
    expect(on.kilo).toMatchObject({ outcome: 'used', byokFallback: 'allowed' });
  });

  describe('a catalog-mode key that serves the model only over another API', () => {
    beforeEach(() => {
      jest
        .mocked(findDirectByokCatalogModels)
        .mockResolvedValue([catalogModel('synthetic', ['chat_completions'])]);
    });

    test('shows the API error as used and Kilo’s route as refused when falling back is off', async () => {
      const { steps, kilo } = await preview(
        [{ providerId: 'synthetic', catalogMode: true }],
        false,
        'responses'
      );

      expect(steps.find(step => step.route === 'unsupported-api-kind')).toMatchObject({
        outcome: 'used',
      });
      expect(kilo).toMatchObject({ outcome: 'skipped', byokFallback: 'refused' });
    });

    test('shows the API error as used when Kilo’s gateways cannot serve the API either', async () => {
      const { steps, kilo } = await preview(
        [{ providerId: 'synthetic', catalogMode: true }],
        true,
        'generate_content'
      );

      expect(steps.find(step => step.route === 'unsupported-api-kind')).toMatchObject({
        outcome: 'used',
      });
      expect(kilo).toMatchObject({ outcome: 'skipped', servesApiKind: false });
    });

    test('shows the API error as skipped and Kilo’s route as used when falling back is on', async () => {
      const { steps, kilo } = await preview(
        [{ providerId: 'synthetic', catalogMode: true }],
        true,
        'responses'
      );

      expect(steps.find(step => step.route === 'unsupported-api-kind')).toMatchObject({
        outcome: 'skipped',
      });
      expect(kilo).toMatchObject({ outcome: 'used', byokFallback: 'allowed' });
    });
  });

  describe.each([false, true])('a disabled key (falling back %s)', fallback => {
    test('outside catalog mode is not configured, and the preview says why', async () => {
      jest
        .mocked(findDirectByokCatalogModels)
        .mockResolvedValue([catalogModel('synthetic', ['chat_completions'])]);

      const { steps, kilo } = await preview(
        [{ providerId: 'synthetic', catalogMode: false, isEnabled: false }],
        fallback
      );

      expect(steps.find(step => step.route === 'direct-byok')).toMatchObject({
        reason: 'not-catalog-mode',
        outcome: 'skipped',
      });
      expect(kilo).toMatchObject({ outcome: 'used', byokFallback: 'none' });
    });

    test.each(['openrouter', 'vercel-ai-gateway'] as const)(
      'for a %s key whose gateway does not offer the model is not configured',
      async providerId => {
        jest.mocked(getModelGatewayUserByokProviders).mockResolvedValue([]);

        const { steps, kilo } = await preview([{ providerId, isEnabled: false }], fallback);

        expect(steps.find(step => step.route === 'gateway-byok')).toMatchObject({
          reason: 'model-unavailable',
          outcome: 'skipped',
        });
        expect(kilo).toMatchObject({ outcome: 'used', byokFallback: 'none' });
      }
    );

    test('for an offered gateway is not configured either', async () => {
      const { steps, kilo } = await preview(
        [{ providerId: 'openrouter', isEnabled: false }],
        fallback
      );

      expect(steps.find(step => step.route === 'gateway-byok')).toMatchObject({
        reason: 'disabled',
        outcome: 'skipped',
      });
      expect(kilo).toMatchObject({ outcome: 'used', byokFallback: 'none' });
    });

    test('in catalog mode is not configured either', async () => {
      jest
        .mocked(findDirectByokCatalogModels)
        .mockResolvedValue([catalogModel('synthetic', ['chat_completions'])]);

      const { steps, kilo } = await preview(
        [{ providerId: 'synthetic', catalogMode: true, isEnabled: false }],
        fallback
      );

      expect(steps.find(step => step.route === 'direct-byok')).toMatchObject({
        reason: 'disabled',
      });
      expect(kilo).toMatchObject({ outcome: 'used', byokFallback: 'none' });
    });
  });

  test('marks a key that is not in catalog mode as not configured', async () => {
    jest
      .mocked(findDirectByokCatalogModels)
      .mockResolvedValue([catalogModel('synthetic', ['chat_completions'])]);

    const { kilo } = await preview([{ providerId: 'synthetic', catalogMode: false }], false);

    expect(kilo).toMatchObject({ outcome: 'used', byokFallback: 'none' });
  });
});
