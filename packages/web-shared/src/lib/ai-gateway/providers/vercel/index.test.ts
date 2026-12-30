// @jest-needs-db
import {
  OrganizationDataRegionSchema,
  type OrganizationDataRegion,
} from '@kilocode/db/schema-types';
import { afterEach, beforeAll, beforeEach, describe, it, expect, jest } from '@jest/globals';

import type {
  GatewayRequest,
  OpenRouterProviderConfig,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import type * as MapModelIdToVercelModule from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';
import type * as RoutingConfigModule from '@kilocode/web-shared/lib/ai-gateway/providers/routing-config';
import type * as VercelModule from '@kilocode/web-shared/lib/ai-gateway/providers/vercel';
import { createCachedFetch } from '@kilocode/web-shared/lib/cached-fetch';

type UnknownFn = (...args: never[]) => unknown;

const mockRoutingConfigFns = new Map<string, UnknownFn>();
const mockGatewayCacheFns = new Map<string, UnknownFn>();
const mockMapModelFns = new Map<string, UnknownFn>();

function setGatewayCacheMocks(entries: Record<string, UnknownFn>) {
  for (const [key, fn] of Object.entries(entries)) mockGatewayCacheFns.set(key, fn);
}

function resetModuleMockOverrides() {
  mockRoutingConfigFns.clear();
  mockGatewayCacheFns.clear();
  mockMapModelFns.clear();
}

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/routing-config', () => {
  const actual = jest.requireActual<typeof RoutingConfigModule>(
    '@kilocode/web-shared/lib/ai-gateway/providers/routing-config'
  );
  return {
    __esModule: true,
    ...actual,
    get getRuntimeGatewayRoutingConfig() {
      return (
        mockRoutingConfigFns.get('getRuntimeGatewayRoutingConfig') ??
        actual.getRuntimeGatewayRoutingConfig
      );
    },
  };
});

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache', () => {
  const actual = jest.requireActual<Record<string, UnknownFn>>(
    '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache'
  );
  const proxy: Record<string, unknown> = { __esModule: true, ...actual };
  for (const name of [
    'getVercelModelsMetadataFromDatabase',
    'getVercelLanguageModelIdsFromDatabase',
    'getCachedVercelInferenceProviderIdsForModel',
    'getCachedVercelLanguageModelEndpointsForModel',
    'getCachedVercelModelEndpointsForModelWithSource',
    'getOpenRouterModelsMetadataFromDatabase',
    'getOpenRouterChatModelIdsFromDatabase',
    'isValidOpenRouterModelId',
    'resolveOpenRouterModelAlias',
  ]) {
    Object.defineProperty(proxy, name, {
      enumerable: true,
      configurable: true,
      get: () => mockGatewayCacheFns.get(name) ?? actual[name],
    });
  }
  return proxy;
});

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel', () => {
  const actual = jest.requireActual<typeof MapModelIdToVercelModule>(
    '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel'
  );
  return {
    __esModule: true,
    ...actual,
    get mapModelIdToVercel() {
      return mockMapModelFns.get('mapModelIdToVercel') ?? actual.mapModelIdToVercel;
    },
    get resolveVercelModelId() {
      return mockMapModelFns.get('resolveVercelModelId') ?? actual.resolveVercelModelId;
    },
    get getVercelModelIdOverrides() {
      return mockMapModelFns.get('getVercelModelIdOverrides') ?? actual.getVercelModelIdOverrides;
    },
  };
});

const actualMapModelIdToVercel = jest.requireActual<typeof MapModelIdToVercelModule>(
  '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel'
);

let applyVercelSettings: typeof VercelModule.applyVercelSettings;
let canRouteToVercel: typeof VercelModule.canRouteToVercel;
let canRouteVercelModelWithAllowedProviders: typeof VercelModule.canRouteVercelModelWithAllowedProviders;
let canRouteToVercelInRegion: typeof VercelModule.canRouteToVercelInRegion;
let convertProviderOptions: typeof VercelModule.convertProviderOptions;
let getAnthropicProviderOptionsForVercel: typeof VercelModule.getAnthropicProviderOptionsForVercel;
let getNonChatGatewayOptions: typeof VercelModule.getNonChatGatewayOptions;
let getVercelInferenceProviderConfigForUserByok: typeof VercelModule.getVercelInferenceProviderConfigForUserByok;
let getVercelInferenceProvidersExcludingIgnored: typeof VercelModule.getVercelInferenceProvidersExcludingIgnored;
let hasVercelInferenceProviderFor: typeof VercelModule.hasVercelInferenceProviderFor;
let isValidVercelModelId: typeof VercelModule.isValidVercelModelId;
let shouldRouteToVercel: typeof VercelModule.shouldRouteToVercel;
let GatewayRoutingConfigUnavailableError: typeof RoutingConfigModule.GatewayRoutingConfigUnavailableError;

// Import the subject once after top-level jest.mock registrations (SWC does not
// hoist jest.mock from @jest/globals above static imports).
beforeAll(async () => {
  ({
    applyVercelSettings,
    canRouteToVercel,
    canRouteVercelModelWithAllowedProviders,
    canRouteToVercelInRegion,
    convertProviderOptions,
    getAnthropicProviderOptionsForVercel,
    getNonChatGatewayOptions,
    getVercelInferenceProviderConfigForUserByok,
    getVercelInferenceProvidersExcludingIgnored,
    hasVercelInferenceProviderFor,
    isValidVercelModelId,
    shouldRouteToVercel,
  } = await import('@kilocode/web-shared/lib/ai-gateway/providers/vercel'));
  ({ GatewayRoutingConfigUnavailableError } =
    await import('@kilocode/web-shared/lib/ai-gateway/providers/routing-config'));
});

const originalFriendliApiKey = process.env.FRIENDLI_API_KEY;
const originalOpenAiApiKey = process.env.OPENAI_API_KEY;

beforeEach(() => {
  resetModuleMockOverrides();
});

afterEach(() => {
  resetModuleMockOverrides();
  if (originalFriendliApiKey === undefined) {
    delete process.env.FRIENDLI_API_KEY;
  } else {
    process.env.FRIENDLI_API_KEY = originalFriendliApiKey;
  }
  if (originalOpenAiApiKey === undefined) {
    delete process.env.OPENAI_API_KEY;
  } else {
    process.env.OPENAI_API_KEY = originalOpenAiApiKey;
  }
});

describe('getAnthropicProviderOptionsForVercel', () => {
  it('maps chat completion verbosity to Anthropic effort', () => {
    const request: GatewayRequest = {
      kind: 'chat_completions',
      body: {
        model: 'anthropic/claude-sonnet-4.5',
        messages: [{ role: 'user', content: 'hello' }],
        verbosity: 'high',
      },
    };

    expect(getAnthropicProviderOptionsForVercel(request)).toEqual({
      effort: 'high',
    });
  });

  it('maps responses text verbosity to Anthropic effort', () => {
    const request: GatewayRequest = {
      kind: 'responses',
      body: {
        model: 'anthropic/claude-sonnet-4.5',
        input: 'hello',
        text: { verbosity: 'low' },
      },
    };

    expect(getAnthropicProviderOptionsForVercel(request)).toEqual({
      effort: 'low',
    });
  });

  it('returns undefined when no Anthropic options are needed', () => {
    const request: GatewayRequest = {
      kind: 'chat_completions',
      body: {
        model: 'anthropic/claude-sonnet-4.5',
        messages: [{ role: 'user', content: 'hello' }],
      },
    };

    expect(getAnthropicProviderOptionsForVercel(request)).toBe(undefined);
  });
});

describe('hasVercelInferenceProviderFor', () => {
  it('accepts when a translated OpenRouter provider is available on Vercel', () => {
    expect(hasVercelInferenceProviderFor(['amazon-bedrock'], ['anthropic', 'bedrock'])).toBe(true);
  });

  it('accepts Google Vertex preferences for Vertex Anthropic endpoint metadata', () => {
    expect(hasVercelInferenceProviderFor(['google-vertex'], ['vertexAnthropic'])).toBe(true);
  });

  it('accepts providers outside the known provider registry', () => {
    expect(hasVercelInferenceProviderFor(['future-provider'], ['future-provider'])).toBe(true);
  });

  it('rejects when none of the requested providers are available on Vercel', () => {
    expect(hasVercelInferenceProviderFor(['google-vertex'], ['anthropic', 'bedrock'])).toBe(false);
  });

  it('accepts an empty only list when provider data is available', () => {
    expect(hasVercelInferenceProviderFor([], ['anthropic'])).toBe(true);
  });

  it('returns undefined when the model has no cached provider entry', () => {
    expect(hasVercelInferenceProviderFor(['google-vertex'], null)).toBeUndefined();
  });
});

describe('canRouteVercelModelWithAllowedProviders', () => {
  it('matches providers through canonical ids', () => {
    expect(
      canRouteVercelModelWithAllowedProviders(['vertexAnthropic'], new Set(['google-vertex']))
    ).toBe(true);
    expect(
      canRouteVercelModelWithAllowedProviders(['anthropic'], new Set(['amazon-bedrock']))
    ).toBe(false);
  });

  it('rejects empty and virtual-only allow-lists', () => {
    expect(canRouteVercelModelWithAllowedProviders(['anthropic'], new Set())).toBe(false);
    expect(canRouteVercelModelWithAllowedProviders(['anthropic'], new Set(['virtual']))).toBe(
      false
    );
  });

  it('fails open when endpoint metadata is unavailable', () => {
    expect(canRouteVercelModelWithAllowedProviders(null, new Set(['anthropic']))).toBe(true);
  });
});

describe('getVercelInferenceProviderConfigForUserByok', () => {
  it('sends a zai key to the Coding Plan endpoint first and the plain credential second', () => {
    expect(
      getVercelInferenceProviderConfigForUserByok({ providerId: 'zai', decryptedAPIKey: 'k' })
    ).toEqual([
      'zai',
      [{ apiKey: 'k', baseURL: 'https://api.z.ai/api/coding/paas/v4' }, { apiKey: 'k' }],
    ]);
  });

  it.each([
    ['azure', { apiKey: 'k', resourceName: 'resource' }, { apiKey: 'k', resourceName: 'resource' }],
    ['bedrock', { apiKey: 'k', region: 'us-east-1' }, { apiKey: 'k', region: 'us-east-1' }],
    [
      'vertex',
      {
        project: 'project',
        location: 'us-east5',
        googleCredentials: { privateKey: 'private-key', clientEmail: 'gateway@example.com' },
      },
      {
        project: 'project',
        location: 'us-east5',
        googleCredentials: { privateKey: 'private-key', clientEmail: 'gateway@example.com' },
      },
    ],
    ['openai', 'sk-openai', { apiKey: 'sk-openai' }],
  ] as const)('produces exactly one credential for a %s key', (providerId, stored, expected) => {
    const decryptedAPIKey = typeof stored === 'string' ? stored : JSON.stringify(stored);

    const [key, list] = getVercelInferenceProviderConfigForUserByok({
      providerId,
      decryptedAPIKey,
    });

    expect(key).toBe(providerId);
    expect(list).toEqual([expected]);
  });
});

describe('getVercelInferenceProvidersExcludingIgnored', () => {
  it('treats an empty only list as unrestricted', () => {
    expect(getVercelInferenceProvidersExcludingIgnored([], [], ['anthropic', 'bedrock'])).toEqual([
      'anthropic',
      'bedrock',
    ]);
  });

  it('leaves a provider eligible for an endpoint-scoped ignore entry', () => {
    expect(
      getVercelInferenceProvidersExcludingIgnored(['amazon-bedrock/turbo'], undefined, [
        'bedrock',
        'anthropic',
      ])
    ).toEqual(['bedrock', 'anthropic']);
  });

  it('returns available providers minus translated ignored providers', () => {
    expect(
      getVercelInferenceProvidersExcludingIgnored(['amazon-bedrock'], undefined, [
        'anthropic',
        'bedrock',
        'vertex',
      ])
    ).toEqual(['anthropic', 'vertex']);
  });

  it('excludes normalized Vertex Anthropic endpoints for Google Vertex ignores', () => {
    expect(
      getVercelInferenceProvidersExcludingIgnored(['google-vertex'], undefined, [
        'anthropic',
        'vertexAnthropic',
      ])
    ).toEqual(['anthropic']);
  });

  it('intersects the available providers with only before excluding ignored providers', () => {
    expect(
      getVercelInferenceProvidersExcludingIgnored(
        ['google-vertex'],
        ['amazon-bedrock', 'google-vertex', 'openai'],
        ['anthropic', 'bedrock', 'vertex']
      )
    ).toEqual(['bedrock']);
  });

  it('returns an empty list when all available providers are ignored', () => {
    expect(
      getVercelInferenceProvidersExcludingIgnored(['anthropic', 'amazon-bedrock'], undefined, [
        'anthropic',
        'bedrock',
      ])
    ).toEqual([]);
  });

  it('preserves and filters providers outside the known provider registry', () => {
    expect(
      getVercelInferenceProvidersExcludingIgnored(['future-provider'], undefined, [
        'anthropic',
        'future-provider',
        'another-future-provider',
      ])
    ).toEqual(['anthropic', 'another-future-provider']);
  });
});

describe('convertProviderOptions', () => {
  it.each([
    { sort: 'price', expected: 'cost' },
    { sort: 'throughput', expected: 'tps' },
    { sort: 'latency', expected: 'ttft' },
  ] as const)(
    'converts sort $sort to $expected alongside existing preferences',
    ({ sort, expected }) => {
      const request: GatewayRequest = {
        kind: 'chat_completions',
        body: {
          model: 'anthropic/claude-sonnet-4.5',
          messages: [{ role: 'user', content: 'hello' }],
          provider: {
            sort,
            only: ['anthropic', 'amazon-bedrock'],
            order: ['amazon-bedrock'],
            zdr: true,
            data_collection: 'deny',
          },
        },
      };
      const originalRequest = structuredClone(request);

      expect(convertProviderOptions(request, null).gateway).toMatchObject({
        sort: expected,
        only: ['anthropic', 'bedrock'],
        order: ['bedrock'],
        zeroDataRetention: true,
        disallowPromptTraining: true,
      });
      expect(request).toEqual(originalRequest);
    }
  );

  it.each([
    undefined,
    null,
    'future-sort',
    'toString',
    42,
    true,
    ['price'],
    {},
    { by: 'price' },
    { by: 'latency', partition: 'none' },
  ])('omits unsupported sort %j without rejecting the conversion', sort => {
    const request: GatewayRequest = {
      kind: 'chat_completions',
      body: {
        model: 'anthropic/claude-sonnet-4.5',
        messages: [{ role: 'user', content: 'hello' }],
        provider: { sort: sort as OpenRouterProviderConfig['sort'] },
      },
    };

    expect(convertProviderOptions(request, null).gateway?.sort).toBeUndefined();
  });

  it('emits only available non-ignored providers without changing provider.only', () => {
    const request: GatewayRequest = {
      kind: 'chat_completions',
      body: {
        model: 'anthropic/claude-sonnet-4.5',
        messages: [{ role: 'user', content: 'hello' }],
        provider: {
          only: ['anthropic', 'amazon-bedrock'],
          ignore: ['amazon-bedrock'],
        },
      },
    };

    const provider = request.body.provider;
    const providerOptions = convertProviderOptions(request, ['anthropic', 'bedrock', 'vertex']);

    expect(providerOptions.gateway?.only).toEqual(['anthropic']);
    expect(provider?.only).toEqual(['anthropic', 'amazon-bedrock']);
  });

  it('passes providers outside the known provider registry through unchanged', () => {
    const request: GatewayRequest = {
      kind: 'chat_completions',
      body: {
        model: 'future/model',
        messages: [{ role: 'user', content: 'hello' }],
        provider: {
          only: ['future-provider'],
          order: ['another-future-provider'],
        },
      },
    };

    expect(convertProviderOptions(request, null).gateway).toMatchObject({
      only: ['future-provider'],
      order: ['another-future-provider'],
    });
  });

  // Pins the chat path's divergence from `getNonChatGatewayOptions`: the chat path is already
  // vetted by `canRouteToVercel`, so it emits the mapped `only` list even when none of the listed
  // providers is compatible, while the non-chat path rejects the request instead.
  it('emits a mapped only list with no compatible provider, unlike the non-chat path', () => {
    const request: GatewayRequest = {
      kind: 'chat_completions',
      body: {
        model: 'anthropic/claude-sonnet-4.5',
        messages: [{ role: 'user', content: 'hello' }],
        provider: { only: ['google-vertex'] },
      },
    };

    expect(hasVercelInferenceProviderFor(['google-vertex'], ['anthropic', 'bedrock'])).toBe(false);
    expect(convertProviderOptions(request, ['anthropic', 'bedrock']).gateway?.only).toEqual([
      'vertex',
    ]);
  });

  it('filters ignored providers from an explicit only list when metadata is unavailable', () => {
    const request: GatewayRequest = {
      kind: 'chat_completions',
      body: {
        model: 'vendor/model',
        messages: [{ role: 'user', content: 'hello' }],
        provider: {
          only: ['gmicloud', 'openai'],
          ignore: ['openai'],
        },
      },
    };

    expect(convertProviderOptions(request, null).gateway?.only).toEqual(['gmicloud']);
  });

  it('still rejects ignore-only routing when metadata is unavailable', () => {
    const request: GatewayRequest = {
      kind: 'chat_completions',
      body: {
        model: 'vendor/model',
        messages: [{ role: 'user', content: 'hello' }],
        provider: { ignore: ['openai'] },
      },
    };

    expect(() => convertProviderOptions(request, null)).toThrow(
      'Vercel inference provider data is unavailable to apply provider.ignore'
    );
  });

  it('forwards no only list for an empty only list', () => {
    const request: GatewayRequest = {
      kind: 'chat_completions',
      body: {
        model: 'vendor/model',
        messages: [{ role: 'user', content: 'hello' }],
        provider: { only: [] },
      },
    };

    expect(convertProviderOptions(request, null).gateway?.only).toBeUndefined();
  });

  it('leaves an endpoint-ignored provider in an explicit only list', () => {
    const request: GatewayRequest = {
      kind: 'chat_completions',
      body: {
        model: 'vendor/model',
        messages: [{ role: 'user', content: 'hello' }],
        provider: { only: ['openai'], ignore: ['openai/turbo'] },
      },
    };

    expect(convertProviderOptions(request, null).gateway?.only).toEqual(['openai']);
  });

  it('normalizes case, whitespace, and aliases in an explicit only list', () => {
    const request: GatewayRequest = {
      kind: 'chat_completions',
      body: {
        model: 'vendor/model',
        messages: [{ role: 'user', content: 'hello' }],
        provider: { only: [' Amazon-Bedrock ', ' TYPESAFE/fp8'] },
      },
    };

    expect(convertProviderOptions(request, null).gateway?.only).toEqual(['bedrock', 'typesafe-ai']);
  });

  it('maps Vertex Anthropic to the routed vertex id in forwarded only and order lists', () => {
    const request: GatewayRequest = {
      kind: 'chat_completions',
      body: {
        model: 'vendor/model',
        messages: [{ role: 'user', content: 'hello' }],
        provider: { only: ['vertexAnthropic'], order: ['vertexAnthropic'] },
      },
    };

    expect(convertProviderOptions(request, null).gateway).toMatchObject({
      only: ['vertex'],
      order: ['vertex'],
    });
  });
});

const unrestrictedRouting = {
  requestedModel: 'anthropic/claude-sonnet-4.5',
  boundedSpending: false,
};

describe('shouldRouteToVercel', () => {
  async function loadShouldRouteToVercel(
    options: {
      model?: string;
      optOut?: boolean;
      /** The model's stored OpenRouter endpoint tags, or null when OpenRouter does not list it. */
      openRouterEndpointTags?: string[] | null;
      /** Replaces the stored OpenRouter models derived from `openRouterEndpointTags`. */
      openRouterModels?: Record<string, { endpoints: { tag?: string }[]; aliasTarget?: string }>;
      /** The Vercel model ids Vercel serves; defaults to `model`. */
      vercelModelIds?: string[];
      vercelInferenceProviders?: string[] | null;
      vercelEndpoints?:
        | {
            providerId: string;
            hasNoTraining: boolean;
            hasZdr: boolean;
            regions: Set<OrganizationDataRegion>;
          }[]
        | null;
    } = {}
  ) {
    const {
      model = 'anthropic/claude-sonnet-4.5',
      optOut = false,
      openRouterEndpointTags = ['anthropic'],
      openRouterModels: storedOpenRouterModels,
      vercelModelIds = [model],
      vercelInferenceProviders = ['anthropic'],
      vercelEndpoints = vercelInferenceProviders?.map(providerId => ({
        providerId,
        hasNoTraining: true,
        hasZdr: true,
        regions: new Set<OrganizationDataRegion>(),
      })) ?? null,
    } = options;
    const openRouterModels = storedOpenRouterModels
      ? Object.fromEntries(
          Object.entries(storedOpenRouterModels).map(([id, { endpoints, aliasTarget }]) => [
            id,
            { id, endpoints, ...(aliasTarget && { alias_target: { slug: aliasTarget } }) },
          ])
        )
      : openRouterEndpointTags
        ? { [model]: { id: model, endpoints: openRouterEndpointTags.map(tag => ({ tag })) } }
        : {};
    resetModuleMockOverrides();
    mockRoutingConfigFns.set(
      'getRuntimeGatewayRoutingConfig',
      jest.fn(async () => ({
        vercelOptOutModels: new Set(optOut ? [model] : []),
      }))
    );
    mockMapModelFns.set(
      'getVercelModelIdOverrides',
      jest.fn(async () => new Map())
    );
    setGatewayCacheMocks({
      getVercelLanguageModelIdsFromDatabase: jest.fn(async () => new Set(vercelModelIds)),
      getCachedVercelInferenceProviderIdsForModel: jest.fn(async () => vercelInferenceProviders),
      getCachedVercelLanguageModelEndpointsForModel: jest.fn(async () => vercelEndpoints),
      getCachedVercelModelEndpointsForModelWithSource: jest.fn(async () => ({
        endpoints: vercelEndpoints,
        coldDefault: false,
      })),
      getOpenRouterModelsMetadataFromDatabase: jest.fn(async () => openRouterModels),
      // Like the real check, an unavailable OpenRouter model list counts every id as served.
      isValidOpenRouterModelId: jest.fn(
        async (modelId: string) =>
          Object.keys(openRouterModels).length === 0 || Object.hasOwn(openRouterModels, modelId)
      ),
      resolveOpenRouterModelAlias: jest.fn(
        async (modelId: string) => storedOpenRouterModels?.[modelId]?.aliasTarget ?? modelId
      ),
    });
    return shouldRouteToVercel;
  }

  it('uses resolved provider policy instead of unrestricted request preferences', async () => {
    const shouldRouteToVercel = await loadShouldRouteToVercel();

    await expect(
      shouldRouteToVercel(unrestrictedRouting, async () => ({
        only: ['google-vertex'],
      }))
    ).resolves.toBe(false);
  });

  it('routes to Vercel when the resolved provider policy allows a Vercel provider', async () => {
    const shouldRouteToVercel = await loadShouldRouteToVercel();

    await expect(
      shouldRouteToVercel(unrestrictedRouting, async () => ({
        only: ['anthropic'],
      }))
    ).resolves.toBe(true);
  });

  it('allows Vercel routing with an unrecognized sort preference', async () => {
    const shouldRouteToVercel = await loadShouldRouteToVercel();
    const provider: OpenRouterProviderConfig = {
      sort: 'future-sort' as OpenRouterProviderConfig['sort'],
      only: ['anthropic'],
    };

    await expect(shouldRouteToVercel(unrestrictedRouting, async () => provider)).resolves.toBe(
      true
    );
  });

  it('routes eligible traffic to Vercel without per-user randomization', async () => {
    const shouldRouteToVercel = await loadShouldRouteToVercel();

    await expect(shouldRouteToVercel(unrestrictedRouting, async () => undefined)).resolves.toBe(
      true
    );
  });

  describe('Chat Completions media input', () => {
    const model = 'google/gemini-3.5-flash-lite';
    const audio = { type: 'input_audio', input_audio: { data: 'AAAA', format: 'wav' } };
    const video = { type: 'video_url', video_url: { url: 'data:video/webm;base64,AAAA' } };
    const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } };

    function routingWith(part: typeof audio | typeof video | typeof image) {
      const request = {
        kind: 'chat_completions',
        body: {
          model,
          messages: [
            { role: 'user', content: [{ type: 'text', text: 'Describe this' }, part] },
            { role: 'assistant', content: 'Done' },
            { role: 'user', content: 'What about the input_audio and video_url fields?' },
          ],
        },
      } as GatewayRequest;
      return { requestedModel: model, boundedSpending: false, request };
    }

    it.each([audio, video])('prefers OpenRouter for $type in an earlier turn', async part => {
      const shouldRouteToVercel = await loadShouldRouteToVercel({ model });
      await expect(shouldRouteToVercel(routingWith(part), async () => undefined)).resolves.toBe(
        false
      );
    });

    it('keeps images and text mentioning media fields on Vercel', async () => {
      const shouldRouteToVercel = await loadShouldRouteToVercel({ model });
      await expect(shouldRouteToVercel(routingWith(image), async () => undefined)).resolves.toBe(
        true
      );
    });

    it('respects an organization that disables OpenRouter', async () => {
      const shouldRouteToVercel = await loadShouldRouteToVercel({ model });
      await expect(
        shouldRouteToVercel(
          { ...routingWith(audio), openRouterDisabled: true },
          async () => undefined
        )
      ).resolves.toBe(true);
    });

    it('keeps a provider available only through Vercel when pinned', async () => {
      const shouldRouteToVercel = await loadShouldRouteToVercel({
        model,
        openRouterEndpointTags: ['google-ai-studio'],
        vercelInferenceProviders: ['vertex'],
      });
      await expect(
        shouldRouteToVercel(routingWith(video), async () => ({ only: ['google-vertex'] }))
      ).resolves.toBe(true);
    });
  });

  describe('Responses media input', () => {
    const model = 'google/gemini-3.5-flash-lite';
    const audio = { type: 'input_audio', input_audio: { data: 'AAAA', format: 'wav' } };

    async function routesToVercel(input: unknown) {
      const shouldRouteToVercel = await loadShouldRouteToVercel({ model });
      const request = { kind: 'responses', body: { model, input } } as GatewayRequest;
      return shouldRouteToVercel(
        { requestedModel: model, boundedSpending: false, request },
        async () => undefined
      );
    }

    it.each([undefined, 'message'])(
      'prefers OpenRouter for input_audio with type %s',
      async type => {
        await expect(
          routesToVercel([
            { type, role: 'user', content: [audio] },
            { role: 'user', content: 'Transcribe that again' },
          ])
        ).resolves.toBe(false);
      }
    );

    it('keeps native video and audio file attachments on Vercel', async () => {
      const content = [
        { type: 'input_video', video_url: 'data:video/webm;base64,AAAA' },
        { type: 'input_file', filename: 'clip.wav', file_data: 'data:audio/wav;base64,AAAA' },
      ];
      await expect(routesToVercel([{ role: 'user', content }])).resolves.toBe(true);
    });

    it('ignores media markers in plain text and non-message items', async () => {
      await expect(routesToVercel('Describe input_audio')).resolves.toBe(true);
      await expect(routesToVercel([{ type: 'reasoning', content: [audio] }])).resolves.toBe(true);
    });
  });

  it('stays on OpenRouter when data_collection is deny and no Vercel endpoint guarantees no training', async () => {
    const shouldRouteToVercel = await loadShouldRouteToVercel({
      model: 'minimax/minimax-m4',
      openRouterEndpointTags: ['minimax'],
      vercelModelIds: ['minimax/minimax-m4'],
      vercelInferenceProviders: ['minimax'],
      vercelEndpoints: [
        { providerId: 'minimax', hasNoTraining: false, hasZdr: false, regions: new Set() },
      ],
    });

    await expect(
      shouldRouteToVercel(
        { requestedModel: 'minimax/minimax-m4', boundedSpending: false },
        async () => ({ data_collection: 'deny' })
      )
    ).resolves.toBe(false);
  });

  describe('with a model opted out of Vercel routing', () => {
    // Telnyx serves this model on Vercel but not on OpenRouter.
    const model = 'deepseek/deepseek-v4.1-flash-1017';
    const routing = { requestedModel: model, boundedSpending: false };
    const providerData = {
      model,
      openRouterEndpointTags: ['deepseek', 'deepinfra/fp8'],
      vercelInferenceProviders: ['deepseek', 'telnyx'],
    };

    it('stays on OpenRouter without provider routing settings', async () => {
      const shouldRouteToVercel = await loadShouldRouteToVercel({ ...providerData, optOut: true });

      await expect(shouldRouteToVercel(routing, async () => undefined)).resolves.toBe(false);
    });

    it('stays on OpenRouter for an endpoint-scoped ignore that imposes no provider filter', async () => {
      const shouldRouteToVercel = await loadShouldRouteToVercel({
        ...providerData,
        optOut: true,
        openRouterEndpointTags: [],
      });

      await expect(
        shouldRouteToVercel(routing, async () => ({ ignore: ['deepseek/turbo'] }))
      ).resolves.toBe(false);
    });

    it('routes to Vercel when only Vercel serves the providers `only` allows', async () => {
      const shouldRouteToVercel = await loadShouldRouteToVercel({ ...providerData, optOut: true });

      await expect(shouldRouteToVercel(routing, async () => ({ only: ['telnyx'] }))).resolves.toBe(
        true
      );
    });

    // Pins the opt-out fallback path reading the provider config exactly once: both halves of
    // the decision (the opt-out exemption and `canRouteToVercel`) must see one snapshot.
    it('reads the provider config once while deciding an opted-out model', async () => {
      const shouldRouteToVercel = await loadShouldRouteToVercel({ ...providerData, optOut: true });
      const getRoutingProviderConfig = jest.fn(async () => ({ only: ['telnyx'] }));

      await expect(shouldRouteToVercel(routing, getRoutingProviderConfig)).resolves.toBe(true);
      expect(getRoutingProviderConfig).toHaveBeenCalledTimes(1);
    });

    // Regression test for a double read: a second read could observe a different config than the
    // one the decision was computed from, so the decision must come from the first value alone.
    it('decides an opted-out model from the first provider config read', async () => {
      const shouldRouteToVercel = await loadShouldRouteToVercel({ ...providerData, optOut: true });
      const configs: (OpenRouterProviderConfig | undefined)[] = [{ only: ['telnyx'] }, undefined];
      const getRoutingProviderConfig = jest.fn(async () => configs.shift());

      await expect(shouldRouteToVercel(routing, getRoutingProviderConfig)).resolves.toBe(true);
      expect(getRoutingProviderConfig).toHaveBeenCalledTimes(1);
    });

    it('stays on OpenRouter when `only` allows a provider OpenRouter serves', async () => {
      const shouldRouteToVercel = await loadShouldRouteToVercel({ ...providerData, optOut: true });

      await expect(
        shouldRouteToVercel(routing, async () => ({ only: ['telnyx', 'deepinfra'] }))
      ).resolves.toBe(false);
    });

    it.each([true, false])(
      'stays on OpenRouter when `only` names providers on neither gateway (opted out: %s)',
      async optOut => {
        const shouldRouteToVercel = await loadShouldRouteToVercel({ ...providerData, optOut });

        await expect(
          shouldRouteToVercel(routing, async () => ({ only: ['unknown-provider'] }))
        ).resolves.toBe(false);
      }
    );

    it('routes to Vercel when ignored providers leave only Vercel providers', async () => {
      const shouldRouteToVercel = await loadShouldRouteToVercel({ ...providerData, optOut: true });

      await expect(
        shouldRouteToVercel(routing, async () => ({ ignore: ['deepseek', 'deepinfra'] }))
      ).resolves.toBe(true);
    });

    it('routes to Vercel when OpenRouter does not serve the model', async () => {
      const shouldRouteToVercel = await loadShouldRouteToVercel({
        ...providerData,
        optOut: true,
        openRouterModels: { 'vendor/other-model': { endpoints: [{ tag: 'vendor' }] } },
      });

      await expect(shouldRouteToVercel(routing, async () => undefined)).resolves.toBe(true);
    });

    it('stays on OpenRouter when its model list is unavailable', async () => {
      const shouldRouteToVercel = await loadShouldRouteToVercel({
        ...providerData,
        optOut: true,
        openRouterEndpointTags: null,
      });

      await expect(shouldRouteToVercel(routing, async () => undefined)).resolves.toBe(false);
    });

    it('stays on OpenRouter when its endpoints for the model are unknown', async () => {
      const shouldRouteToVercel = await loadShouldRouteToVercel({
        ...providerData,
        optOut: true,
        openRouterEndpointTags: null,
      });

      await expect(shouldRouteToVercel(routing, async () => ({ only: ['telnyx'] }))).resolves.toBe(
        false
      );
    });

    it('stays on OpenRouter when Vercel inference provider data is unavailable', async () => {
      const shouldRouteToVercel = await loadShouldRouteToVercel({
        ...providerData,
        optOut: true,
        vercelInferenceProviders: null,
      });

      await expect(shouldRouteToVercel(routing, async () => ({ only: ['telnyx'] }))).resolves.toBe(
        false
      );
    });

    it('leaves a spend-bounded request on OpenRouter', async () => {
      const shouldRouteToVercel = await loadShouldRouteToVercel({ ...providerData, optOut: true });

      await expect(
        shouldRouteToVercel({ ...routing, boundedSpending: true }, async () => ({
          only: ['telnyx'],
        }))
      ).resolves.toBe(false);
    });
  });

  describe('with a latest alias opted out of Vercel routing', () => {
    const alias = '~vendor/model-latest';
    const target = 'vendor/model-2';
    const routing = { requestedModel: alias, boundedSpending: false };

    function loadForAlias(options: { targetEndpointTags?: string[] | null; optOut?: boolean }) {
      const { targetEndpointTags = ['vendor'], optOut = true } = options;
      return loadShouldRouteToVercel({
        model: alias,
        optOut,
        // OpenRouter lists the alias itself without endpoints; its target carries them.
        openRouterModels: {
          [alias]: { endpoints: [], aliasTarget: target },
          ...(targetEndpointTags && {
            [target]: { endpoints: targetEndpointTags.map(tag => ({ tag })) },
          }),
        },
        vercelModelIds: [target],
        vercelInferenceProviders: ['vendor', 'telnyx'],
      });
    }

    it('stays on OpenRouter when its target serves a provider `only` allows', async () => {
      const shouldRouteToVercel = await loadForAlias({});

      await expect(shouldRouteToVercel(routing, async () => ({ only: ['vendor'] }))).resolves.toBe(
        false
      );
    });

    it('routes to Vercel when the alias is not opted out', async () => {
      const shouldRouteToVercel = await loadForAlias({ optOut: false });

      await expect(shouldRouteToVercel(routing, async () => ({ only: ['vendor'] }))).resolves.toBe(
        true
      );
    });

    it('routes to Vercel when only Vercel serves the providers `only` allows', async () => {
      const shouldRouteToVercel = await loadForAlias({});

      await expect(shouldRouteToVercel(routing, async () => ({ only: ['telnyx'] }))).resolves.toBe(
        true
      );
    });

    it('stays on OpenRouter when the metadata of its target is missing', async () => {
      const shouldRouteToVercel = await loadForAlias({ targetEndpointTags: null });

      await expect(shouldRouteToVercel(routing, async () => ({ only: ['telnyx'] }))).resolves.toBe(
        false
      );
    });
  });

  it('leaves a spend-bounded request on OpenRouter without resolving provider policy', async () => {
    const shouldRouteToVercel = await loadShouldRouteToVercel();
    const getRoutingProviderConfig = jest.fn(async () => undefined);

    await expect(
      shouldRouteToVercel(
        { ...unrestrictedRouting, boundedSpending: true },
        getRoutingProviderConfig
      )
    ).resolves.toBe(false);
    expect(getRoutingProviderConfig).not.toHaveBeenCalled();
  });

  describe('with OpenRouter disabled', () => {
    const openRouterDisabled = { ...unrestrictedRouting, openRouterDisabled: true };

    it('routes a model opted out of Vercel routing to Vercel', async () => {
      const shouldRouteToVercel = await loadShouldRouteToVercel({ optOut: true });

      await expect(shouldRouteToVercel(openRouterDisabled, async () => undefined)).resolves.toBe(
        true
      );
    });

    it('still honors the opt-out list when OpenRouter is not disabled', async () => {
      const shouldRouteToVercel = await loadShouldRouteToVercel({ optOut: true });

      await expect(
        shouldRouteToVercel(
          { ...unrestrictedRouting, openRouterDisabled: false },
          async () => undefined
        )
      ).resolves.toBe(false);
    });

    it('leaves a spend-bounded request off Vercel', async () => {
      const shouldRouteToVercel = await loadShouldRouteToVercel({ optOut: true });
      const getRoutingProviderConfig = jest.fn(async () => undefined);

      await expect(
        shouldRouteToVercel(
          { ...openRouterDisabled, boundedSpending: true },
          getRoutingProviderConfig
        )
      ).resolves.toBe(false);
      expect(getRoutingProviderConfig).not.toHaveBeenCalled();
    });

    it('does not route a model Vercel does not serve', async () => {
      const shouldRouteToVercel = await loadShouldRouteToVercel({ optOut: true });

      await expect(
        shouldRouteToVercel(
          { ...openRouterDisabled, requestedModel: 'vendor/unknown-model' },
          async () => undefined
        )
      ).resolves.toBe(false);
    });

    it('still applies the resolved provider policy', async () => {
      const shouldRouteToVercel = await loadShouldRouteToVercel({ optOut: true });

      await expect(
        shouldRouteToVercel(openRouterDisabled, async () => ({ only: ['google-vertex'] }))
      ).resolves.toBe(false);
    });
  });
});

describe('canRouteToVercel', () => {
  type EndpointFixture = {
    providerId: string;
    hasNoTraining?: boolean;
    hasZdr?: boolean;
    regions?: OrganizationDataRegion[];
  };

  async function loadCanRouteToVercel(
    vercelInferenceProviders: string[] | null = ['anthropic'],
    endpoints?: readonly EndpointFixture[] | null
  ) {
    const resolvedEndpoints =
      endpoints === undefined
        ? (vercelInferenceProviders?.map(providerId => ({
            providerId,
            hasNoTraining: true,
            hasZdr: true,
            regions: new Set<OrganizationDataRegion>(),
          })) ?? null)
        : endpoints
          ? endpoints.map(ep => ({
              providerId: ep.providerId,
              hasNoTraining: ep.hasNoTraining ?? false,
              hasZdr: ep.hasZdr ?? false,
              regions: new Set(ep.regions ?? []),
            }))
          : null;
    resetModuleMockOverrides();
    setGatewayCacheMocks({
      getVercelLanguageModelIdsFromDatabase: jest.fn(
        async () => new Set(['anthropic/claude-sonnet-4.5'])
      ),
      getCachedVercelInferenceProviderIdsForModel: jest.fn(async () => vercelInferenceProviders),
      getCachedVercelLanguageModelEndpointsForModel: jest.fn(async () => resolvedEndpoints),
    });
    return canRouteToVercel;
  }

  it('rejects a model Vercel does not serve', async () => {
    const canRouteToVercel = await loadCanRouteToVercel();

    await expect(canRouteToVercel('vendor/unknown-model', undefined)).resolves.toBe(false);
  });

  it('rejects an only list with no provider available on Vercel', async () => {
    const canRouteToVercel = await loadCanRouteToVercel();

    await expect(
      canRouteToVercel('anthropic/claude-sonnet-4.5', { only: ['google-vertex'] })
    ).resolves.toBe(false);
  });

  it('rejects an ignore list when inference provider data is unavailable', async () => {
    const canRouteToVercel = await loadCanRouteToVercel(null);

    await expect(
      canRouteToVercel('anthropic/claude-sonnet-4.5', { ignore: ['openai'] })
    ).resolves.toBe(false);
  });

  it('does not treat an endpoint-scoped ignore as a whole-provider ignore', async () => {
    const unavailable = await loadCanRouteToVercel(null);
    await expect(
      unavailable('anthropic/claude-sonnet-4.5', { ignore: ['openai/turbo'] })
    ).resolves.toBe(true);

    const available = await loadCanRouteToVercel(['anthropic']);
    await expect(
      available('anthropic/claude-sonnet-4.5', {
        only: ['google-vertex'],
        ignore: ['openai/turbo'],
      })
    ).resolves.toBe(false);
  });

  it('accepts a served model with compatible provider settings', async () => {
    const canRouteToVercel = await loadCanRouteToVercel();

    await expect(
      canRouteToVercel('anthropic/claude-sonnet-4.5', {
        only: ['anthropic'],
        ignore: ['amazon-bedrock'],
      })
    ).resolves.toBe(true);
  });

  describe('under privacy constraints', () => {
    it('rejects data_collection: deny when no Vercel endpoint guarantees no training', async () => {
      const canRouteToVercel = await loadCanRouteToVercel(
        ['anthropic'],
        [{ providerId: 'anthropic', hasNoTraining: false, hasZdr: true }]
      );

      await expect(
        canRouteToVercel('anthropic/claude-sonnet-4.5', { data_collection: 'deny' })
      ).resolves.toBe(false);
    });

    it('accepts asymmetric privacy guarantees when the requested policy alone is satisfied', async () => {
      const noTrainingOnly = await loadCanRouteToVercel(
        ['anthropic'],
        [{ providerId: 'anthropic', hasNoTraining: true, hasZdr: false }]
      );
      await expect(
        noTrainingOnly('anthropic/claude-sonnet-4.5', { data_collection: 'deny' })
      ).resolves.toBe(true);

      const zdrOnly = await loadCanRouteToVercel(
        ['anthropic'],
        [{ providerId: 'anthropic', hasNoTraining: false, hasZdr: true }]
      );
      await expect(zdrOnly('anthropic/claude-sonnet-4.5', { zdr: true })).resolves.toBe(true);
    });

    it('accepts data_collection: allow even when Vercel endpoints lack has_no_training', async () => {
      const canRouteToVercel = await loadCanRouteToVercel(
        ['anthropic'],
        [{ providerId: 'anthropic', hasNoTraining: false, hasZdr: false }]
      );

      await expect(
        canRouteToVercel('anthropic/claude-sonnet-4.5', { data_collection: 'allow' })
      ).resolves.toBe(true);
    });

    it('rejects data_collection: deny when only narrows to a training Vercel provider', async () => {
      const canRouteToVercel = await loadCanRouteToVercel(
        ['anthropic', 'bedrock'],
        [
          { providerId: 'anthropic', hasNoTraining: false, hasZdr: false },
          { providerId: 'bedrock', hasNoTraining: true, hasZdr: true },
        ]
      );

      await expect(
        canRouteToVercel('anthropic/claude-sonnet-4.5', {
          data_collection: 'deny',
          only: ['anthropic'],
        })
      ).resolves.toBe(false);
      await expect(
        canRouteToVercel('anthropic/claude-sonnet-4.5', {
          data_collection: 'deny',
          only: ['amazon-bedrock'],
        })
      ).resolves.toBe(true);
    });

    it('rejects data_collection: deny when ignore excludes every non-training Vercel provider', async () => {
      const canRouteToVercel = await loadCanRouteToVercel(
        ['anthropic', 'bedrock'],
        [
          { providerId: 'anthropic', hasNoTraining: false, hasZdr: false },
          { providerId: 'bedrock', hasNoTraining: true, hasZdr: true },
        ]
      );

      await expect(
        canRouteToVercel('anthropic/claude-sonnet-4.5', {
          data_collection: 'deny',
          ignore: ['amazon-bedrock'],
        })
      ).resolves.toBe(false);
    });

    it('rejects zdr: true when no Vercel endpoint guarantees ZDR', async () => {
      const canRouteToVercel = await loadCanRouteToVercel(
        ['anthropic'],
        [{ providerId: 'anthropic', hasNoTraining: true, hasZdr: false }]
      );

      await expect(canRouteToVercel('anthropic/claude-sonnet-4.5', { zdr: true })).resolves.toBe(
        false
      );
    });

    it('requires data_collection: deny and zdr: true to hold on the same Vercel endpoint', async () => {
      const canRouteToVercel = await loadCanRouteToVercel(
        ['anthropic', 'bedrock'],
        [
          { providerId: 'anthropic', hasNoTraining: true, hasZdr: false },
          { providerId: 'bedrock', hasNoTraining: false, hasZdr: true },
        ]
      );

      await expect(
        canRouteToVercel('anthropic/claude-sonnet-4.5', { data_collection: 'deny', zdr: true })
      ).resolves.toBe(false);
    });

    it.each([
      ['unavailable (null)', null],
      ['empty ([])', []],
    ] as const)('fails closed when endpoint privacy metadata is %s', async (_label, endpoints) => {
      const canRouteToVercel = await loadCanRouteToVercel(['anthropic'], endpoints);

      await expect(
        canRouteToVercel('anthropic/claude-sonnet-4.5', { data_collection: 'deny' })
      ).resolves.toBe(false);
      await expect(canRouteToVercel('anthropic/claude-sonnet-4.5', { zdr: true })).resolves.toBe(
        false
      );
    });
  });
});

describe('canRouteToVercelInRegion', () => {
  const MODEL = 'openai/gpt-5';
  type RegionalEndpointFixture = {
    providerId: string;
    regions: OrganizationDataRegion[];
    hasNoTraining?: boolean;
    hasZdr?: boolean;
  };
  const regionalEndpoints: Record<string, RegionalEndpointFixture[]> = {
    [MODEL]: [
      { providerId: 'openai', regions: ['eu', 'us'], hasNoTraining: true, hasZdr: true },
      { providerId: 'bedrock', regions: ['us'], hasNoTraining: true, hasZdr: true },
    ],
  };

  async function loadCanRouteToVercelInRegion(
    endpointsByModel: Record<string, RegionalEndpointFixture[]>
  ) {
    resetModuleMockOverrides();
    const getCachedVercelLanguageModelEndpointsForModel = jest.fn(async (vercelModelId: string) => {
      const endpoints = endpointsByModel[vercelModelId];
      return endpoints
        ? endpoints.map(ep => ({
            providerId: ep.providerId,
            hasNoTraining: ep.hasNoTraining ?? true,
            hasZdr: ep.hasZdr ?? true,
            regions: new Set(ep.regions),
          }))
        : null;
    });
    setGatewayCacheMocks({
      getVercelLanguageModelIdsFromDatabase: jest.fn(async () => new Set()),
      getCachedVercelLanguageModelEndpointsForModel,
    });
    mockMapModelFns.set(
      'mapModelIdToVercel',
      jest.fn(async (modelId: string) =>
        actualMapModelIdToVercel.mapResolvedModelIdToVercel(modelId, new Map())
      )
    );
    return {
      getCachedVercelLanguageModelEndpointsForModel,
      canRouteToVercelInRegion,
    };
  }

  it('accepts a model some provider serves in the region', async () => {
    const { canRouteToVercelInRegion } = await loadCanRouteToVercelInRegion(regionalEndpoints);

    await expect(canRouteToVercelInRegion(MODEL, undefined, 'eu')).resolves.toBe(true);
  });

  it('rejects a model no provider serves in the region', async () => {
    const { canRouteToVercelInRegion } = await loadCanRouteToVercelInRegion(regionalEndpoints);

    await expect(canRouteToVercelInRegion(MODEL, undefined, 'jp')).resolves.toBe(false);
  });

  it('rejects a model with providers but none pinnable', async () => {
    const { canRouteToVercelInRegion } = await loadCanRouteToVercelInRegion({
      [MODEL]: [{ providerId: 'openai', regions: [] }],
    });

    await expect(canRouteToVercelInRegion(MODEL, undefined, 'eu')).resolves.toBe(false);
  });

  it('rejects a model Vercel does not list', async () => {
    const { canRouteToVercelInRegion } = await loadCanRouteToVercelInRegion({});

    await expect(canRouteToVercelInRegion('vendor/unknown', undefined, 'eu')).resolves.toBe(false);
  });

  it('looks the model up under its Vercel id', async () => {
    const { canRouteToVercelInRegion, getCachedVercelLanguageModelEndpointsForModel } =
      await loadCanRouteToVercelInRegion({
        'zai/glm-5.2': [{ providerId: 'zai', regions: ['au'] }],
      });

    await expect(canRouteToVercelInRegion('z-ai/glm-5.2', undefined, 'au')).resolves.toBe(true);
    expect(getCachedVercelLanguageModelEndpointsForModel).toHaveBeenCalledWith('zai/glm-5.2');
  });

  describe('under provider routing settings', () => {
    it.each([
      ['only names the in-region provider', { only: ['openai'] }, true],
      [
        'only names just a provider that serves the model elsewhere',
        { only: ['amazon-bedrock'] },
        false,
      ],
      [
        'only names an in-region and an out-of-region provider',
        { only: ['amazon-bedrock', 'openai'] },
        true,
      ],
      ['ignore names the in-region provider', { ignore: ['openai'] }, false],
      ['ignore names only the out-of-region provider', { ignore: ['amazon-bedrock'] }, true],
      [
        'only and ignore leave no in-region provider',
        { only: ['openai'], ignore: ['openai'] },
        false,
      ],
    ] as const)('when %s', async (_name, provider, expected) => {
      const { canRouteToVercelInRegion } = await loadCanRouteToVercelInRegion(regionalEndpoints);

      await expect(
        canRouteToVercelInRegion(
          MODEL,
          {
            only: 'only' in provider ? [...provider.only] : undefined,
            ignore: 'ignore' in provider ? [...provider.ignore] : undefined,
          },
          'eu'
        )
      ).resolves.toBe(expected);
    });

    it('translates OpenRouter provider ids to Vercel’s', async () => {
      const { canRouteToVercelInRegion } = await loadCanRouteToVercelInRegion({
        [MODEL]: [{ providerId: 'bedrock', regions: ['eu'] }],
      });

      await expect(
        canRouteToVercelInRegion(MODEL, { only: ['amazon-bedrock'] }, 'eu')
      ).resolves.toBe(true);
      await expect(
        canRouteToVercelInRegion(MODEL, { ignore: ['amazon-bedrock'] }, 'eu')
      ).resolves.toBe(false);
    });

    it('requires privacy guarantees on the in-region endpoint itself', async () => {
      const { canRouteToVercelInRegion } = await loadCanRouteToVercelInRegion({
        [MODEL]: [
          { providerId: 'openai', regions: ['eu'], hasNoTraining: false, hasZdr: false },
          { providerId: 'openai', regions: ['us'], hasNoTraining: true, hasZdr: true },
        ],
      });

      await expect(
        canRouteToVercelInRegion(MODEL, { data_collection: 'deny' }, 'eu')
      ).resolves.toBe(false);
      await expect(canRouteToVercelInRegion(MODEL, { zdr: true }, 'eu')).resolves.toBe(false);
      await expect(
        canRouteToVercelInRegion(MODEL, { data_collection: 'deny', zdr: true }, 'us')
      ).resolves.toBe(true);
    });
  });
});

describe('isValidVercelModelId', () => {
  async function loadIsValidVercelModelId({
    vercelModelIds,
    openRouterModelIds = [],
    overrides = [],
    aliases = {},
  }: {
    vercelModelIds: string[];
    openRouterModelIds?: string[];
    overrides?: [string, string][];
    aliases?: Record<string, string>;
  }) {
    resetModuleMockOverrides();
    setGatewayCacheMocks({
      getVercelLanguageModelIdsFromDatabase: jest.fn(async () => new Set(vercelModelIds)),
      getOpenRouterChatModelIdsFromDatabase: jest.fn(async () => new Set(openRouterModelIds)),
      isValidOpenRouterModelId: jest.fn(async (modelId: string) =>
        openRouterModelIds.includes(modelId)
      ),
    });
    const overrideMap = new Map(overrides);
    mockMapModelFns.set(
      'resolveVercelModelId',
      jest.fn(async (modelId: string) => ({
        vercelModelId: actualMapModelIdToVercel.mapResolvedModelIdToVercel(
          aliases[modelId] ?? modelId,
          overrideMap
        ),
        overrides: overrideMap,
      }))
    );
    return isValidVercelModelId;
  }

  it('accepts a model whose Vercel id is listed and rejects one that is not', async () => {
    const isValidVercelModelId = await loadIsValidVercelModelId({
      vercelModelIds: ['alibaba/qwen3.5-flash'],
    });

    await expect(isValidVercelModelId('qwen/qwen3.5-flash')).resolves.toBe(true);
    await expect(isValidVercelModelId('vendor/unknown-model')).resolves.toBe(false);
  });

  it.each([
    ['zai/glm-5', 'z-ai/glm-5'],
    ['alibaba/qwen3-coder', 'qwen/qwen3-coder'],
    ['mistral/mistral-small', 'mistralai/mistral-small'],
    ['spacexai/grok-5', 'x-ai/grok-5'],
    ['bytedance/seed-2.0', 'bytedance-seed/seed-2.0'],
  ])('rejects the raw Vercel id %s but accepts %s', async (vercelId, kiloId) => {
    const isValidVercelModelId = await loadIsValidVercelModelId({
      vercelModelIds: [vercelId],
      openRouterModelIds: [kiloId],
    });

    await expect(isValidVercelModelId(vercelId)).resolves.toBe(false);
    await expect(isValidVercelModelId(kiloId)).resolves.toBe(true);
  });

  it('accepts a Vercel-only model under its OpenRouter-style id only', async () => {
    const isValidVercelModelId = await loadIsValidVercelModelId({
      vercelModelIds: [
        'zai/glm-vercel-only',
        'reflection/beta',
        'alibaba/qwen3.8-max',
        'inclusionai/ling-3.0-flash-fin',
      ],
    });

    await expect(isValidVercelModelId('z-ai/glm-vercel-only')).resolves.toBe(true);
    await expect(isValidVercelModelId('zai/glm-vercel-only')).resolves.toBe(false);
    await expect(isValidVercelModelId('reflection/beta')).resolves.toBe(true);
    await expect(isValidVercelModelId('qwen/qwen3.8-max')).resolves.toBe(true);
    await expect(isValidVercelModelId('alibaba/qwen3.8-max')).resolves.toBe(false);
    await expect(isValidVercelModelId('inclusionai/ling-3.0-flash-fin')).resolves.toBe(true);
  });

  it('rejects the Vercel id an override maps to', async () => {
    const isValidVercelModelId = await loadIsValidVercelModelId({
      vercelModelIds: ['meta/muse-wonder-1.0'],
      openRouterModelIds: ['meta/muse-wonder'],
      overrides: [['meta/muse-wonder', 'meta/muse-wonder-1.0']],
    });

    await expect(isValidVercelModelId('meta/muse-wonder')).resolves.toBe(true);
    await expect(isValidVercelModelId('meta/muse-wonder-1.0')).resolves.toBe(false);
  });

  it.each([
    ['claude-sonnet-5', 'anthropic/claude-sonnet-5', 'anthropic/claude-sonnet-5'],
    ['deepseek-v4-flash', 'deepseek/deepseek-v4-flash', 'deepseek/deepseek-v4-flash'],
    ['glm-5', 'z-ai/glm-5', 'zai/glm-5'],
  ])('does not let a stale override revive %s', async (alias, id, vercelId) => {
    const isValidVercelModelId = await loadIsValidVercelModelId({
      vercelModelIds: [vercelId],
      openRouterModelIds: [id],
      overrides: [[alias, vercelId]],
    });

    await expect(isValidVercelModelId(alias)).resolves.toBe(false);
    await expect(isValidVercelModelId(id)).resolves.toBe(true);
  });

  it('keeps an override whose target is genuinely Vercel-only', async () => {
    const isValidVercelModelId = await loadIsValidVercelModelId({
      vercelModelIds: ['zai/glm-5'],
      openRouterModelIds: ['vendor/other'],
      overrides: [['glm-5', 'zai/glm-5']],
    });
    await expect(isValidVercelModelId('glm-5')).resolves.toBe(true);
  });

  it('accepts the catalog free ID but not the Vercel ID it maps to', async () => {
    const isValidVercelModelId = await loadIsValidVercelModelId({
      vercelModelIds: ['nvidia/nemotron-3.5-lightning-free'],
      openRouterModelIds: ['nvidia/nemotron-3.5-lightning:free'],
      overrides: [['nvidia/nemotron-3.5-lightning:free', 'nvidia/nemotron-3.5-lightning-free']],
    });

    await expect(isValidVercelModelId('nvidia/nemotron-3.5-lightning:free')).resolves.toBe(true);
    await expect(isValidVercelModelId('nvidia/nemotron-3.5-lightning-free')).resolves.toBe(false);
  });

  it('accepts a latest alias that resolves to a model Vercel serves', async () => {
    const isValidVercelModelId = await loadIsValidVercelModelId({
      vercelModelIds: ['zai/glm-5'],
      openRouterModelIds: ['~z-ai/glm-latest', 'z-ai/glm-5'],
      aliases: { '~z-ai/glm-latest': 'z-ai/glm-5' },
    });

    await expect(isValidVercelModelId('~z-ai/glm-latest')).resolves.toBe(true);
  });

  it("assumes a model is valid while Vercel's model list is unavailable", async () => {
    const isValidVercelModelId = await loadIsValidVercelModelId({ vercelModelIds: [] });

    await expect(isValidVercelModelId('vendor/unknown-model')).resolves.toBe(true);
    await expect(isValidVercelModelId('zai/glm-5')).resolves.toBe(true);
  });
});

describe('applyVercelSettings BYOK pinning', () => {
  function byokRequest(ignore: string[]): GatewayRequest {
    return {
      kind: 'chat_completions',
      body: {
        model: 'anthropic/claude-sonnet-4.5',
        messages: [{ role: 'user', content: 'hello' }],
        provider: { ignore },
      },
    };
  }

  // `userByok` is built from the providers that actually serve the requested
  // model, so the realistic partial-ignore case is two endpoints for the same
  // model: Anthropic direct and Bedrock both serve Claude.
  const bedrockCredentials = JSON.stringify({
    accessKeyId: 'AKIAEXAMPLE',
    secretAccessKey: 'secret',
    region: 'us-east-1',
  });
  const azureCredentials = JSON.stringify({
    apiKey: 'azure-api-key',
    resourceName: 'example-resource',
    modelMappings: [
      {
        gatewayModelSlug: 'openai/gpt-5.4-nano',
        customModelId: 'custom-gpt-5.4-nano',
      },
    ],
  });
  const vertexCredentials = JSON.stringify({
    project: 'example-project',
    location: 'us-east5',
    googleCredentials: {
      privateKey: '-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----\n',
      clientEmail: 'gateway@example-project.iam.gserviceaccount.com',
    },
  });

  it('rejects an empty userByok before touching the request', async () => {
    const request: GatewayRequest = {
      kind: 'chat_completions',
      body: {
        // Vercel serves this model under `alibaba/qwen3-max`, so a mutated request is detectable.
        model: 'qwen/qwen3-max',
        messages: [{ role: 'user', content: 'hello' }],
        provider: { ignore: [] },
      },
    };
    const before = structuredClone(request);

    await expect(applyVercelSettings('qwen/qwen3-max', request, [], null)).rejects.toThrow(
      new Error('Invalid state: userByok should be null or not empty')
    );

    expect(request).toEqual(before);
    expect(request.body.model).toBe('qwen/qwen3-max');
    expect(request.body.provider).toEqual({ ignore: [] });
    expect(request.body).not.toHaveProperty('providerOptions');
  });

  it.each([
    { sort: 'throughput', expected: 'tps' },
    { sort: 'future-sort', expected: undefined },
  ])('converts sort $sort without changing BYOK pinning', async ({ sort, expected }) => {
    const request = byokRequest([]);
    request.body.provider = { sort: sort as OpenRouterProviderConfig['sort'] };

    await applyVercelSettings(
      'anthropic/claude-sonnet-4.5',
      request,
      [
        { decryptedAPIKey: 'sk-anthropic', providerId: 'anthropic' },
        { decryptedAPIKey: bedrockCredentials, providerId: 'bedrock' },
      ],
      null
    );

    expect(request.body.providerOptions?.gateway).toEqual({
      sort: expected,
      only: ['anthropic', 'bedrock'],
      byok: {
        anthropic: [{ apiKey: 'sk-anthropic' }],
        bedrock: [{ accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'secret', region: 'us-east-1' }],
      },
      sessionAffinity: true,
    });
    expect(request.body.provider).toBeUndefined();
  });

  it('keeps the same gateway options on BYOK and managed paths for identical provider preferences', async () => {
    const provider = {
      sort: 'latency' as const,
      zdr: true,
      data_collection: 'deny' as const,
    };
    const byok = byokRequest([]);
    byok.body.provider = { ...provider };
    const managed: GatewayRequest = {
      kind: 'chat_completions',
      body: {
        model: 'anthropic/claude-sonnet-4.5',
        messages: [{ role: 'user', content: 'hello' }],
        provider: { ...provider },
      },
    };

    await applyVercelSettings(
      'anthropic/claude-sonnet-4.5',
      byok,
      [{ decryptedAPIKey: 'sk-anthropic', providerId: 'anthropic' }],
      null
    );
    const managedOptions = convertProviderOptions(managed, null).gateway;
    if (!managedOptions) {
      throw new Error('convertProviderOptions did not produce managed gateway options');
    }

    const gatewayOptions = byok.body.providerOptions?.gateway;
    if (!gatewayOptions) {
      throw new Error('applyVercelSettings did not produce BYOK gateway options');
    }
    const byokCredentials = gatewayOptions.byok;
    expect(byokCredentials).toEqual({ anthropic: [{ apiKey: 'sk-anthropic' }] });
    for (const [key, value] of Object.entries(managedOptions)) {
      if (key === 'only' || key === 'order' || key === 'sessionId') {
        continue;
      }
      expect(gatewayOptions[key as keyof typeof gatewayOptions]).toEqual(value);
    }
    expect(gatewayOptions.zeroDataRetention).toBe(true);
    expect(gatewayOptions.disallowPromptTraining).toBe(true);
  });

  it('sets zeroDataRetention and disallowPromptTraining in the BYOK gateway options', async () => {
    const request = byokRequest([]);
    request.body.provider = { zdr: true, data_collection: 'deny' };

    await applyVercelSettings(
      'anthropic/claude-sonnet-4.5',
      request,
      [
        { decryptedAPIKey: 'sk-anthropic', providerId: 'anthropic' },
        { decryptedAPIKey: bedrockCredentials, providerId: 'bedrock' },
      ],
      null
    );

    expect(request.body.providerOptions?.gateway).toMatchObject({
      zeroDataRetention: true,
      disallowPromptTraining: true,
      only: ['anthropic', 'bedrock'],
      byok: {
        anthropic: [{ apiKey: 'sk-anthropic' }],
        bedrock: [{ accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'secret', region: 'us-east-1' }],
      },
    });
    expect(request.body.provider).toBeUndefined();
  });

  it('leaves zeroDataRetention and disallowPromptTraining unset when the provider settings omit them', async () => {
    const request = byokRequest([]);
    request.body.provider = { data_collection: 'allow' };

    await applyVercelSettings(
      'anthropic/claude-sonnet-4.5',
      request,
      [{ decryptedAPIKey: 'sk-anthropic', providerId: 'anthropic' }],
      null
    );

    expect(request.body.providerOptions?.gateway?.zeroDataRetention).toBeUndefined();
    expect(request.body.providerOptions?.gateway?.disallowPromptTraining).toBeUndefined();
  });

  it('drops a BYOK provider the caller ignored when another serving provider remains', async () => {
    const request = byokRequest(['anthropic']);

    await applyVercelSettings(
      'anthropic/claude-sonnet-4.5',
      request,
      [
        { decryptedAPIKey: 'sk-anthropic', providerId: 'anthropic' },
        { decryptedAPIKey: bedrockCredentials, providerId: 'bedrock' },
      ],
      null
    );

    expect(request.body.providerOptions?.gateway?.byok).toEqual({
      bedrock: [{ accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'secret', region: 'us-east-1' }],
    });
    expect(request.body.providerOptions?.gateway?.only).toEqual(['bedrock']);
  });

  // Regression: an empty BYOK map sends `only: []` with no credential, so the
  // request loses BYOK pinning and bills Kilo's Vercel account while still
  // counting as BYOK downstream (which skips the zero-balance rejection).
  it('keeps BYOK credentials when the caller ignores every provider it holds keys for', async () => {
    const request = byokRequest(['anthropic']);

    await applyVercelSettings(
      'anthropic/claude-sonnet-4.5',
      request,
      [{ decryptedAPIKey: 'sk-anthropic', providerId: 'anthropic' }],
      null
    );

    expect(request.body.providerOptions?.gateway?.byok).toEqual({
      anthropic: [{ apiKey: 'sk-anthropic' }],
    });
    expect(request.body.providerOptions?.gateway?.only).toEqual(['anthropic']);
  });

  it('does not add managed Friendli credentials to user BYOK settings', async () => {
    process.env.FRIENDLI_API_KEY = 'friendli-managed-key';
    const request = byokRequest([]);

    await applyVercelSettings(
      'anthropic/claude-sonnet-4.5',
      request,
      [{ decryptedAPIKey: 'sk-anthropic', providerId: 'anthropic' }],
      null
    );

    expect(request.body.providerOptions?.gateway?.byok).toEqual({
      anthropic: [{ apiKey: 'sk-anthropic' }],
    });
  });

  it.each<GatewayRequest>([
    {
      kind: 'chat_completions',
      body: {
        model: 'anthropic/claude-sonnet-4.5',
        messages: [{ role: 'user', content: 'hello' }],
      },
    },
    {
      kind: 'messages',
      body: {
        model: 'anthropic/claude-sonnet-4.5',
        messages: [{ role: 'user', content: 'hello' }],
        max_tokens: 100,
      },
    },
    {
      kind: 'responses',
      body: { model: 'anthropic/claude-sonnet-4.5', input: 'hello' },
    },
  ])('forwards Bedrock API key credentials for $kind', async request => {
    const credentials = { apiKey: 'bedrock-api-key', region: 'eu-west-1' };
    await applyVercelSettings(
      'anthropic/claude-sonnet-4.5',
      request,
      [{ decryptedAPIKey: JSON.stringify(credentials), providerId: 'bedrock' }],
      null
    );

    expect(request.body.providerOptions?.gateway?.byok).toEqual({ bedrock: [credentials] });
    expect(request.body.providerOptions?.gateway?.only).toEqual(['bedrock']);
  });

  it('retains a Bedrock API key when the caller ignores its only BYOK provider', async () => {
    const request = byokRequest(['amazon-bedrock']);
    const credentials = { apiKey: 'bedrock-api-key', region: 'us-east-1' };
    await applyVercelSettings(
      'anthropic/claude-sonnet-4.5',
      request,
      [{ decryptedAPIKey: JSON.stringify(credentials), providerId: 'bedrock' }],
      null
    );

    expect(request.body.providerOptions?.gateway?.byok).toEqual({ bedrock: [credentials] });
    expect(request.body.providerOptions?.gateway?.only).toEqual(['bedrock']);
  });

  it('forwards structured Azure credentials', async () => {
    const request = byokRequest([]);

    await applyVercelSettings(
      'openai/gpt-5.4-nano',
      request,
      [{ decryptedAPIKey: azureCredentials, providerId: 'azure' }],
      null
    );

    expect(request.body.providerOptions?.gateway?.byok).toEqual({
      azure: [JSON.parse(azureCredentials)],
    });
    expect(request.body.providerOptions?.gateway?.only).toEqual(['azure']);
  });

  it('rejects malformed Azure credentials without including credential contents', async () => {
    await expect(
      applyVercelSettings(
        'openai/gpt-5.4-nano',
        byokRequest([]),
        [{ decryptedAPIKey: '{"apiKey":"secret"}', providerId: 'azure' }],
        null
      )
    ).rejects.toEqual(new Error('Failed to parse Azure credentials'));
  });

  it.each([
    'bedrock-secret',
    '{"apiKey":"bedrock-secret"',
    '{"apiKey":"bedrock-secret"}',
    '{"apiKey":"bedrock-secret","region":"us-east-1","accessKeyId":"AKIAEXAMPLE","secretAccessKey":"secret"}',
  ])('rejects malformed Bedrock credentials without exposing secrets: %s', async credentials => {
    await expect(
      applyVercelSettings(
        'anthropic/claude-sonnet-4.5',
        byokRequest([]),
        [{ decryptedAPIKey: credentials, providerId: 'bedrock' }],
        null
      )
    ).rejects.toEqual(new Error('Failed to parse AWS credentials'));
  });

  it('uses one Vertex credential key for Anthropic models served by Vertex', async () => {
    const request = byokRequest([]);

    await applyVercelSettings(
      'anthropic/claude-sonnet-4.5',
      request,
      [{ decryptedAPIKey: vertexCredentials, providerId: 'vertex' }],
      null
    );

    expect(request.body.providerOptions?.gateway?.byok).toEqual({
      vertex: [
        {
          project: 'example-project',
          location: 'us-east5',
          googleCredentials: {
            privateKey: '-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----\n',
            clientEmail: 'gateway@example-project.iam.gserviceaccount.com',
          },
        },
      ],
    });
    expect(request.body.providerOptions?.gateway?.only).toEqual(['vertex']);
  });

  it('rejects malformed Vertex credentials without including credential contents', async () => {
    const request = byokRequest([]);

    await expect(
      applyVercelSettings(
        'google/gemini-2.5-flash-lite',
        request,
        [{ decryptedAPIKey: '{"privateKey":"secret"}', providerId: 'vertex' }],
        null
      )
    ).rejects.toThrow('Failed to parse Google Vertex credentials');
  });

  it('pins BYOK inference to the data region', async () => {
    const request = byokRequest([]);

    await applyVercelSettings(
      'openai/gpt-5',
      request,
      [{ decryptedAPIKey: 'sk-user-openai', providerId: 'openai' }],
      'eu'
    );

    expect(request.body.providerOptions?.gateway).toMatchObject({
      only: ['openai'],
      inferenceRegion: { scope: 'zone', geoRegion: 'eu' },
    });
  });

  it('forwards user OpenAI BYOK credentials', async () => {
    const request = byokRequest([]);

    await applyVercelSettings(
      'openai/gpt-5',
      request,
      [{ decryptedAPIKey: 'sk-user-openai', providerId: 'openai' }],
      null
    );

    expect(request.body.providerOptions?.gateway?.byok).toEqual({
      openai: [{ apiKey: 'sk-user-openai' }],
    });
  });

  it('pins Cohere requests to the provider and forwards the user API key', async () => {
    const request: GatewayRequest = {
      kind: 'chat_completions',
      body: {
        model: 'cohere/command-a',
        messages: [{ role: 'user', content: 'hello' }],
      },
    };

    await applyVercelSettings(
      'cohere/command-a',
      request,
      [{ decryptedAPIKey: 'cohere-user-key', providerId: 'cohere' }],
      null
    );

    expect(request.body.model).toBe('cohere/command-a');
    expect(request.body.providerOptions?.gateway).toMatchObject({
      only: ['cohere'],
      byok: { cohere: [{ apiKey: 'cohere-user-key' }] },
    });
  });
});

describe('applyVercelSettings managed requests', () => {
  async function applyManagedVercelSettings(
    requestedModel: string,
    request: GatewayRequest,
    vercelInferenceProviders: string[] | null = ['openai'],
    dataRegion: OrganizationDataRegion | null = null
  ) {
    resetModuleMockOverrides();
    const getVercelInferenceProvidersMock = jest
      .fn<(modelId: string) => Promise<string[] | null>>()
      .mockResolvedValue(vercelInferenceProviders);
    setGatewayCacheMocks({
      getCachedVercelInferenceProviderIdsForModel: getVercelInferenceProvidersMock,
      getVercelLanguageModelIdsFromDatabase: jest.fn(),
    });

    await applyVercelSettings(requestedModel, request, null, dataRegion);
    return getVercelInferenceProvidersMock;
  }

  it.each(OrganizationDataRegionSchema.options)(
    'pins managed inference to the %s data region',
    async region => {
      const request = managedRequest({ only: ['openai'] });

      await applyManagedVercelSettings('moonshotai/kimi-k3', request, ['openai'], region);

      expect(request.body.providerOptions?.gateway).toMatchObject({
        only: ['openai'],
        inferenceRegion: { scope: 'zone', geoRegion: region },
      });
    }
  );

  it('leaves the region unset without a data region', async () => {
    const request = managedRequest();

    await applyManagedVercelSettings('moonshotai/kimi-k3', request);

    expect(request.body.providerOptions?.gateway?.inferenceRegion).toBeUndefined();
  });

  function managedRequest(provider?: GatewayRequest['body']['provider']): GatewayRequest {
    return {
      kind: 'chat_completions',
      body: {
        model: 'moonshotai/kimi-k3',
        messages: [{ role: 'user', content: 'hello' }],
        provider,
      },
    };
  }

  function managedRequestForApi(
    kind: Exclude<GatewayRequest['kind'], 'generate_content'>,
    model: string
  ): GatewayRequest {
    const provider = { ignore: ['openai'] };
    if (kind === 'responses') {
      return { kind, body: { model, input: 'hello', provider } };
    }
    if (kind === 'messages') {
      return {
        kind,
        body: {
          model,
          max_tokens: 128,
          messages: [{ role: 'user', content: 'hello' }],
          provider,
        },
      };
    }
    return {
      kind,
      body: { model, messages: [{ role: 'user', content: 'hello' }], provider },
    };
  }

  it.each(['chat_completions', 'messages', 'responses'] as const)(
    'converts provider.sort for managed %s requests',
    async kind => {
      const request = managedRequestForApi(kind, 'anthropic/claude-sonnet-4.5');
      request.body.provider = { sort: 'latency' };

      await applyManagedVercelSettings('anthropic/claude-sonnet-4.5', request, ['anthropic']);

      expect(request.body.providerOptions?.gateway?.sort).toBe('ttft');
      expect(request.body.provider).toBeUndefined();
    }
  );

  describe.each(['minimax/minimax-m3:free', 'minimax/minimax-m2.7:free'])('%s', modelId => {
    it.each(['chat_completions', 'messages', 'responses'] as const)(
      'preserves the model ID and honors provider preferences for %s requests',
      async kind => {
        const request = managedRequestForApi(kind, modelId);

        const getVercelInferenceProvidersMock = await applyManagedVercelSettings(modelId, request, [
          'minimax',
          'openai',
        ]);

        expect(request.body.model).toBe(modelId);
        expect(request.body.provider).toBeUndefined();
        expect(request.body.providerOptions?.gateway?.only).toEqual(['minimax']);
        expect(getVercelInferenceProvidersMock).toHaveBeenCalledWith(modelId);
      }
    );
  });

  it('does not add managed Friendli credentials from the environment', async () => {
    process.env.FRIENDLI_API_KEY = 'friendli-managed-key';
    const request = managedRequest();

    await applyManagedVercelSettings('moonshotai/kimi-k3', request);

    expect(request.body.providerOptions?.gateway?.byok).toBeUndefined();
  });

  it('does not add managed OpenAI credentials from the environment', async () => {
    process.env.OPENAI_API_KEY = 'openai-managed-key';
    const request = managedRequest({ only: ['openai'] });

    await applyManagedVercelSettings('openai/gpt-5', request);

    expect(request.body.providerOptions?.gateway?.byok).toBeUndefined();
  });
});

describe('applyVercelSettings session affinity', () => {
  const conversationId = 'conversation-hash';

  function requestWithConversationId(
    kind: Exclude<GatewayRequest['kind'], 'generate_content'>,
    id: string | undefined
  ): GatewayRequest {
    const model = 'anthropic/claude-sonnet-4.5';
    const provider = { order: ['google-vertex', 'amazon-bedrock'] };
    if (kind === 'responses') {
      return { kind, body: { model, input: 'hello', provider, prompt_cache_key: id } };
    }
    if (kind === 'messages') {
      return {
        kind,
        body: {
          model,
          max_tokens: 128,
          messages: [{ role: 'user', content: 'hello' }],
          provider,
          session_id: id,
        },
      };
    }
    return {
      kind,
      body: {
        model,
        messages: [{ role: 'user', content: 'hello' }],
        provider,
        prompt_cache_key: id,
      },
    };
  }

  async function loadApplyVercelSettings() {
    resetModuleMockOverrides();
    setGatewayCacheMocks({
      getCachedVercelInferenceProviderIdsForModel: jest.fn(async () => ['vertex', 'bedrock']),
      getVercelLanguageModelIdsFromDatabase: jest.fn(),
    });
    return applyVercelSettings;
  }

  const kinds = ['chat_completions', 'messages', 'responses'] as const;

  it.each(kinds)('sends the conversation ID for managed %s requests', async kind => {
    const applySettings = await loadApplyVercelSettings();
    const request = requestWithConversationId(kind, conversationId);

    await applySettings('anthropic/claude-sonnet-4.5', request, null, null);

    expect(request.body.providerOptions?.gateway).toMatchObject({
      sessionId: conversationId,
      sessionAffinity: true,
      order: ['vertex', 'bedrock'],
    });
  });

  it.each(kinds)('sends the conversation ID for BYOK %s requests', async kind => {
    const request = requestWithConversationId(kind, conversationId);

    await applyVercelSettings(
      'anthropic/claude-sonnet-4.5',
      request,
      [{ decryptedAPIKey: 'sk-anthropic', providerId: 'anthropic' }],
      null
    );

    expect(request.body.providerOptions?.gateway).toMatchObject({
      sessionId: conversationId,
      sessionAffinity: true,
    });
  });

  it.each(kinds)('leaves sessionId unset without a conversation ID for %s', async kind => {
    const applySettings = await loadApplyVercelSettings();
    const managed = requestWithConversationId(kind, undefined);
    const byok = requestWithConversationId(kind, '');

    await applySettings('anthropic/claude-sonnet-4.5', managed, null, null);
    await applySettings(
      'anthropic/claude-sonnet-4.5',
      byok,
      [{ decryptedAPIKey: 'sk-anthropic', providerId: 'anthropic' }],
      null
    );

    for (const request of [managed, byok]) {
      expect(request.body.providerOptions?.gateway?.sessionAffinity).toBe(true);
      expect(request.body.providerOptions?.gateway).not.toHaveProperty('sessionId');
    }
  });
});

describe('getNonChatGatewayOptions', () => {
  type RegionalEndpointFixture = {
    providerId: string;
    regions: OrganizationDataRegion[];
    hasNoTraining?: boolean;
    hasZdr?: boolean;
  };
  async function loadGetOptions(
    vercelInferenceProviders: string[] | null,
    modelEndpoints: {
      endpoints: readonly RegionalEndpointFixture[] | null;
      coldDefault: boolean;
    } = { endpoints: null, coldDefault: true }
  ) {
    resetModuleMockOverrides();
    const getCachedVercelModelEndpointsForModelWithSource = jest.fn(
      async (_vercelModelId: string, _modelType?: string) => ({
        endpoints: modelEndpoints.endpoints
          ? modelEndpoints.endpoints.map(ep => ({
              providerId: ep.providerId,
              hasNoTraining: ep.hasNoTraining ?? true,
              hasZdr: ep.hasZdr ?? true,
              regions: new Set(ep.regions),
            }))
          : null,
        coldDefault: modelEndpoints.coldDefault,
      })
    );
    setGatewayCacheMocks({
      getCachedVercelInferenceProviderIdsForModel: jest.fn(async () => vercelInferenceProviders),
      getCachedVercelModelEndpointsForModelWithSource,
      getVercelLanguageModelIdsFromDatabase: jest.fn(),
    });
    return {
      getOptions: getNonChatGatewayOptions,
      getCachedVercelModelEndpointsForModelWithSource,
    };
  }

  it("applies the request's ignore list to Kilo's route", async () => {
    const { getOptions } = await loadGetOptions(['openai', 'azure']);

    await expect(
      getOptions({
        vercelModelId: 'openai/text-embedding-3-small',
        userByok: null,
        provider: { ignore: ['openai'], order: ['azure'] },
        dataRegion: 'eu',
      })
    ).resolves.toEqual({
      kind: 'routable',
      gateway: {
        only: ['azure'],
        order: ['azure'],
        zeroDataRetention: undefined,
        disallowPromptTraining: undefined,
        inferenceRegion: { scope: 'zone', geoRegion: 'eu' },
      },
    });
  });

  it("translates TypeSafe's OpenRouter slug in the provider allow-list", async () => {
    const { getOptions } = await loadGetOptions(['typesafe-ai', 'digitalocean']);

    await expect(
      getOptions({
        vercelModelId: 'typesafe-ai/jev',
        userByok: null,
        provider: { only: ['typesafe'] },
        dataRegion: null,
      })
    ).resolves.toMatchObject({ kind: 'routable', gateway: { only: ['typesafe-ai'] } });
  });

  it('drops an ignored provider key unless it is the last one', async () => {
    const { getOptions } = await loadGetOptions(null);
    const userByok = [
      { decryptedAPIKey: 'sk-openai', providerId: 'openai' },
      { decryptedAPIKey: 'sk-mistral', providerId: 'mistral' },
    ] as const;

    const some = await getOptions({
      vercelModelId: 'openai/text-embedding-3-small',
      userByok: [...userByok],
      provider: { ignore: ['openai'] },
      dataRegion: 'eu',
    });
    expect(some).toMatchObject({ kind: 'routable', gateway: { only: ['mistral'] } });
    expect(some).not.toHaveProperty('gateway.inferenceRegion');

    const all = await getOptions({
      vercelModelId: 'openai/text-embedding-3-small',
      userByok: [userByok[0]],
      provider: { ignore: ['openai'] },
      dataRegion: null,
    });
    expect(all).toMatchObject({ kind: 'routable', gateway: { only: ['openai'] } });
  });

  it("rejects Kilo's route when the ignore list excludes every provider of the model", async () => {
    const { getOptions } = await loadGetOptions(['azure', 'openai']);

    await expect(
      getOptions({
        vercelModelId: 'openai/text-embedding-3-small',
        userByok: null,
        provider: { ignore: ['openai', 'azure'] },
        dataRegion: null,
      })
    ).resolves.toEqual({ kind: 'no-eligible-provider', providers: ['azure', 'openai'] });
  });

  it('matches OpenRouter slugs in the ignore list against Vercel provider ids', async () => {
    const { getOptions } = await loadGetOptions(['vertex', 'vertexAnthropic', 'bedrock']);

    await expect(
      getOptions({
        vercelModelId: 'anthropic/claude-sonnet-4.5',
        userByok: null,
        provider: { ignore: ['google-vertex', 'amazon-bedrock'] },
        dataRegion: null,
      })
    ).resolves.toEqual({ kind: 'no-eligible-provider', providers: ['vertex', 'bedrock'] });
  });

  it.each([
    ['without an ignore list', { only: ['mistral'] }],
    ['with an ignore list', { only: ['mistral'], ignore: ['azure'] }],
  ])(
    "rejects Kilo's route when the allow-list names no provider of the model, %s",
    async (_, provider) => {
      const { getOptions } = await loadGetOptions(['azure', 'openai']);

      await expect(
        getOptions({
          vercelModelId: 'openai/text-embedding-3-small',
          userByok: null,
          provider,
          dataRegion: null,
        })
      ).resolves.toEqual({ kind: 'no-eligible-provider', providers: ['azure', 'openai'] });
    }
  );

  it('treats an empty allow-list as unrestricted and rejects an exhausted one', async () => {
    const { getOptions } = await loadGetOptions(null);

    await expect(
      getOptions({
        vercelModelId: 'openai/text-embedding-3-small',
        userByok: null,
        provider: { only: [] },
        dataRegion: null,
      })
    ).resolves.toEqual({
      kind: 'routable',
      gateway: {
        only: undefined,
        order: undefined,
        zeroDataRetention: undefined,
        disallowPromptTraining: undefined,
      },
    });
    await expect(
      getOptions({
        vercelModelId: 'openai/text-embedding-3-small',
        userByok: null,
        provider: { only: ['openai'], ignore: ['openai'] },
        dataRegion: null,
      })
    ).resolves.toEqual({ kind: 'no-eligible-provider', providers: [] });
  });

  it('keeps an allow-list that names a provider of the model', async () => {
    const { getOptions } = await loadGetOptions(['azure', 'openai']);

    await expect(
      getOptions({
        vercelModelId: 'openai/text-embedding-3-small',
        userByok: null,
        provider: { only: ['openai', 'mistral'] },
        dataRegion: null,
      })
    ).resolves.toMatchObject({ kind: 'routable', gateway: { only: ['openai', 'mistral'] } });
  });

  it('rejects an allow-list with no matching provider even when an endpoint-scoped ignore is set', async () => {
    const { getOptions } = await loadGetOptions(['anthropic', 'bedrock']);

    await expect(
      getOptions({
        vercelModelId: 'openai/text-embedding-3-small',
        userByok: null,
        provider: { only: ['google-vertex'], ignore: ['openai/turbo'] },
        dataRegion: null,
      })
    ).resolves.toEqual({ kind: 'no-eligible-provider', providers: ['anthropic', 'bedrock'] });
  });

  it('maps Vertex Anthropic to the routed vertex id in non-chat provider options', async () => {
    const { getOptions } = await loadGetOptions(null);

    await expect(
      getOptions({
        vercelModelId: 'openai/text-embedding-3-small',
        userByok: null,
        provider: { only: ['vertexAnthropic'], order: ['vertexAnthropic'] },
        dataRegion: null,
      })
    ).resolves.toMatchObject({
      kind: 'routable',
      gateway: { only: ['vertex'], order: ['vertex'] },
    });
  });

  it("keeps the last provider key even when the request's provider settings exclude it", async () => {
    const { getOptions } = await loadGetOptions(['azure', 'openai']);

    await expect(
      getOptions({
        vercelModelId: 'openai/text-embedding-3-small',
        userByok: [{ decryptedAPIKey: 'sk-openai', providerId: 'openai' }],
        provider: { ignore: ['openai', 'azure'] },
        dataRegion: null,
      })
    ).resolves.toMatchObject({ kind: 'routable', gateway: { only: ['openai'] } });
  });

  it('rejects a route with no endpoint in the requested region', async () => {
    const { getOptions, getCachedVercelModelEndpointsForModelWithSource } = await loadGetOptions(
      ['openai'],
      {
        endpoints: [{ providerId: 'openai', regions: ['us'] }],
        coldDefault: false,
      }
    );

    await expect(
      getOptions({
        vercelModelId: 'openai/text-embedding-3-small',
        userByok: null,
        provider: undefined,
        dataRegion: 'eu',
        modelType: 'embedding',
      })
    ).resolves.toEqual({ kind: 'inference-region-refused', region: 'eu' });
    expect(getCachedVercelModelEndpointsForModelWithSource).toHaveBeenCalledWith(
      'openai/text-embedding-3-small',
      'embedding'
    );
  });

  it('routes when an endpoint serves the model in the requested region', async () => {
    const { getOptions } = await loadGetOptions(['openai'], {
      endpoints: [{ providerId: 'openai', regions: ['eu'] }],
      coldDefault: false,
    });

    await expect(
      getOptions({
        vercelModelId: 'openai/text-embedding-3-small',
        userByok: null,
        provider: undefined,
        dataRegion: 'eu',
        modelType: 'embedding',
      })
    ).resolves.toEqual({
      kind: 'routable',
      gateway: {
        only: undefined,
        order: undefined,
        zeroDataRetention: undefined,
        disallowPromptTraining: undefined,
        inferenceRegion: { scope: 'zone', geoRegion: 'eu' },
      },
    });
  });

  it('fails open on a cold metadata read for a regional route', async () => {
    const { getOptions } = await loadGetOptions(['openai'], {
      endpoints: null,
      coldDefault: true,
    });

    await expect(
      getOptions({
        vercelModelId: 'openai/text-embedding-3-small',
        userByok: null,
        provider: undefined,
        dataRegion: 'eu',
        modelType: 'embedding',
      })
    ).resolves.toMatchObject({ kind: 'routable' });
  });

  it('exempts a provider BYOK route from the regional endpoint check', async () => {
    const { getOptions, getCachedVercelModelEndpointsForModelWithSource } = await loadGetOptions(
      ['openai'],
      { endpoints: [{ providerId: 'openai', regions: ['us'] }], coldDefault: false }
    );

    await expect(
      getOptions({
        vercelModelId: 'openai/text-embedding-3-small',
        userByok: [{ decryptedAPIKey: 'sk-openai', providerId: 'openai' }],
        provider: undefined,
        dataRegion: 'eu',
        modelType: 'embedding',
      })
    ).resolves.toMatchObject({ kind: 'routable', gateway: { only: ['openai'] } });
    expect(getCachedVercelModelEndpointsForModelWithSource).not.toHaveBeenCalled();
  });
});

describe('shouldRouteToVercel cold-default fail-closed', () => {
  it('throws GatewayRoutingConfigUnavailableError when Vercel model metadata failed cold', async () => {
    const coldVercelModelIds = createCachedFetch<ReadonlySet<string>>(
      async () => {
        throw new Error('STS unavailable');
      },
      300_000,
      new Set<string>(),
      { name: 'gatewayModels[vercel]' }
    );
    setGatewayCacheMocks({
      getVercelLanguageModelIdsFromDatabase: coldVercelModelIds,
      getCachedVercelInferenceProviderIdsForModel: jest.fn(async () => null),
      getCachedVercelLanguageModelEndpointsForModel: jest.fn(async () => null),
      getOpenRouterModelsMetadataFromDatabase: jest.fn(async () => ({})),
      isValidOpenRouterModelId: jest.fn(async () => true),
      resolveOpenRouterModelAlias: jest.fn(async (id: string) => id),
    });
    mockRoutingConfigFns.set(
      'getRuntimeGatewayRoutingConfig',
      jest.fn(async () => ({
        vercelOptOutModels: new Set<string>(),
      }))
    );

    await expect(
      shouldRouteToVercel(
        { requestedModel: 'google/gemini-4-neon', boundedSpending: false },
        async () => undefined
      )
    ).rejects.toBeInstanceOf(GatewayRoutingConfigUnavailableError);
  });

  it('throws GatewayRoutingConfigUnavailableError when runtime routing config failed cold', async () => {
    const coldRoutingConfig = createCachedFetch(
      async () => {
        throw new Error('STS unavailable');
      },
      60_000,
      { vercelOptOutModels: new Set<string>() },
      { name: 'runtimeGatewayRoutingConfig' }
    );
    mockRoutingConfigFns.set('getRuntimeGatewayRoutingConfig', coldRoutingConfig);
    setGatewayCacheMocks({
      getVercelModelsMetadataFromDatabase: jest.fn(async () => ({})),
      getVercelLanguageModelIdsFromDatabase: jest.fn(async () => new Set(['google/gemini-4-neon'])),
      getCachedVercelInferenceProviderIdsForModel: jest.fn(async () => null),
      getCachedVercelLanguageModelEndpointsForModel: jest.fn(async () => null),
      getOpenRouterModelsMetadataFromDatabase: jest.fn(async () => ({})),
      isValidOpenRouterModelId: jest.fn(async () => true),
      resolveOpenRouterModelAlias: jest.fn(async (id: string) => id),
    });

    await expect(
      shouldRouteToVercel(
        { requestedModel: 'google/gemini-4-neon', boundedSpending: false },
        async () => undefined
      )
    ).rejects.toBeInstanceOf(GatewayRoutingConfigUnavailableError);
  });

  it('keeps opted-out models on OpenRouter without provider filters even when Vercel metadata failed cold', async () => {
    const coldVercelModelIds = createCachedFetch<ReadonlySet<string>>(
      async () => {
        throw new Error('Vercel catalog unavailable');
      },
      300_000,
      new Set<string>(),
      { name: 'gatewayModels[vercel]' }
    );
    await coldVercelModelIds();
    mockRoutingConfigFns.set(
      'getRuntimeGatewayRoutingConfig',
      jest.fn(async () => ({
        vercelOptOutModels: new Set(['meta/muse-ember-1.1']),
      }))
    );
    setGatewayCacheMocks({
      getVercelLanguageModelIdsFromDatabase: coldVercelModelIds,
      getCachedVercelInferenceProviderIdsForModel: jest.fn(async () => null),
      getCachedVercelLanguageModelEndpointsForModel: jest.fn(async () => null),
      getOpenRouterModelsMetadataFromDatabase: jest.fn(async () => ({})),
      isValidOpenRouterModelId: jest.fn(async () => true),
      resolveOpenRouterModelAlias: jest.fn(async (id: string) => id),
    });

    await expect(
      shouldRouteToVercel(
        { requestedModel: 'meta/muse-ember-1.1', boundedSpending: false },
        async () => undefined
      )
    ).resolves.toBe(false);
    await expect(
      shouldRouteToVercel(
        { requestedModel: 'meta/muse-ember-1.1', boundedSpending: false },
        async () => ({ ignore: ['openai/turbo'] })
      )
    ).resolves.toBe(false);
  });

  it('throws GatewayRoutingConfigUnavailableError for an opted-out model with provider filter when vercelModelIdOverrides failed cold', async () => {
    const coldOverrides = createCachedFetch<ReadonlyMap<string, string>>(
      async () => {
        throw new Error('STS unavailable');
      },
      60_000,
      new Map<string, string>(),
      { name: 'vercelModelIdOverrides' }
    );
    mockRoutingConfigFns.set(
      'getRuntimeGatewayRoutingConfig',
      jest.fn(async () => ({
        vercelOptOutModels: new Set(['meta/muse-ember-1.1']),
      }))
    );
    setGatewayCacheMocks({
      getVercelLanguageModelIdsFromDatabase: jest.fn(async () => new Set(['meta/muse-ember-1.1'])),
      getCachedVercelInferenceProviderIdsForModel: jest.fn(async () => ['telnyx']),
      getCachedVercelLanguageModelEndpointsForModel: jest.fn(async () => null),
      getOpenRouterModelsMetadataFromDatabase: jest.fn(async () => ({
        'meta/muse-ember-1.1': { id: 'meta/muse-ember-1.1', endpoints: [] },
      })),
      isValidOpenRouterModelId: jest.fn(async () => true),
      resolveOpenRouterModelAlias: jest.fn(async (id: string) => id),
    });
    mockMapModelFns.set('getVercelModelIdOverrides', coldOverrides);

    await expect(
      shouldRouteToVercel(
        { requestedModel: 'meta/muse-ember-1.1', boundedSpending: false },
        async () => ({ only: ['telnyx'] })
      )
    ).rejects.toBeInstanceOf(GatewayRoutingConfigUnavailableError);
  });
});
