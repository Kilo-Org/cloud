import { afterAll, afterEach, beforeAll, describe, expect, test } from '@jest/globals';
import { LOCAL_FAKE_TRANSCRIPTION_MODEL_IDS } from '@kilocode/app-shared/local-fake-llm';
import type { CustomPricingTiers } from '@kilocode/db/schema-types';
import {
  hasBestEffortGuessDataCollectionRequirement,
  isDeniedByProviderPrivacy,
  isFreeModel,
} from '@kilocode/web-shared/lib/ai-gateway/is-free-model';
import type * as GatewayModelsCache from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import {
  getOpenRouterModelsMetadataFromDatabase,
  getVercelModelsMetadataFromDatabase,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import {
  customLlmDefinition,
  deleteCustomLlmForTest,
  insertCustomLlmForTest,
  partnerCustomLlmDefinition,
} from '@kilocode/web-shared/tests/helpers/custom-llm.helper';

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache', () => {
  const actual = jest.requireActual<typeof GatewayModelsCache>(
    '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache'
  );
  return {
    ...actual,
    getOpenRouterModelsMetadataFromDatabase: jest.fn(
      actual.getOpenRouterModelsMetadataFromDatabase
    ),
    getVercelModelsMetadataFromDatabase: jest.fn(async () => ({})),
  };
});

const pricing: CustomPricingTiers = [
  {
    start_context_length: 0,
    pricing: {
      prompt_per_million: 2,
      completion_per_million: 8,
      input_cache_read_per_million: null,
      input_cache_write_per_million: null,
    },
  },
];

/**
 * The enablement guard reads the environment on every call, so the cases stub the variables
 * instead of passing an override: a local fake is served only in development, outside Vercel,
 * with a parseable URL.
 */
function stubFakeLlmEnvironment(where: 'local' | 'local-without-url' | 'on-vercel') {
  const stubbed = { ...process.env };
  delete stubbed.VERCEL;
  delete stubbed.FAKE_LLM_URL;
  stubbed.NODE_ENV = 'development';
  if (where !== 'local-without-url') stubbed.FAKE_LLM_URL = 'http://127.0.0.1:11434/v1/';
  if (where === 'on-vercel') stubbed.VERCEL = '1';
  return jest.replaceProperty(process, 'env', stubbed);
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('isFreeModel', () => {
  test('judges custom LLM ids by the same rules as other ids', async () => {
    await expect(isFreeModel('acme/custom-model')).resolves.toBe(false);
    await expect(isFreeModel('acme/custom-model-free')).resolves.toBe(true);
    await expect(isFreeModel('stealth/custom-model')).resolves.toBe(true);
  });

  test.each([
    ['openrouter/free', true],
    ['acme/x:free', true],
    ['stealth/model-alpha', true],
    ['anthropic/claude-haiku-4.5', false],
  ])('judges %s -> %s without reading the environment', async (model, expected) => {
    await expect(isFreeModel(model)).resolves.toBe(expected);
  });

  test('charges nothing for the local fake models while the fake LLM is enabled', async () => {
    stubFakeLlmEnvironment('local');

    await expect(isFreeModel('fake-deterministic')).resolves.toBe(true);
    await expect(isFreeModel('kilo/fake-deterministic')).resolves.toBe(true);
    for (const model of LOCAL_FAKE_TRANSCRIPTION_MODEL_IDS) {
      await expect(isFreeModel(model)).resolves.toBe(true);
      await expect(isFreeModel(`kilo/${model}`)).resolves.toBe(true);
    }
  });

  test('charges for the local fake ids once the fake LLM is not reachable', async () => {
    stubFakeLlmEnvironment('local-without-url');

    await expect(isFreeModel('fake-deterministic')).resolves.toBe(false);
    for (const model of LOCAL_FAKE_TRANSCRIPTION_MODEL_IDS) {
      await expect(isFreeModel(model)).resolves.toBe(false);
    }
  });

  test('charges for the local fake ids on a deployment, where a fake is never served', async () => {
    stubFakeLlmEnvironment('on-vercel');

    await expect(isFreeModel('fake-deterministic')).resolves.toBe(false);
  });
});

describe('isFreeModel model metadata', () => {
  const zeroPricing = { prompt: '0', completion: '0' };
  const paidPricing = { prompt: '0.000001', completion: '0.000002' };

  const textOnly = { input_modalities: ['text', 'image'], output_modalities: ['text'] };

  function mockMetadata(
    endpoints: ReadonlyArray<{ tag: string; pricing?: Record<string, unknown> }> | undefined,
    architecture: Record<string, unknown> | null = textOnly
  ) {
    jest.mocked(getOpenRouterModelsMetadataFromDatabase).mockResolvedValueOnce(
      (endpoints
        ? {
            'acme/metered-model': {
              id: 'acme/metered-model',
              name: 'Metered',
              architecture: architecture ?? undefined,
              endpoints,
            },
          }
        : {}) as Awaited<ReturnType<typeof getOpenRouterModelsMetadataFromDatabase>>
    );
  }

  test('is free when every endpoint is priced at zero', async () => {
    mockMetadata([
      { tag: 'a', pricing: zeroPricing },
      { tag: 'b', pricing: { ...zeroPricing, request: '0', input_cache_read: '0' } },
    ]);

    await expect(isFreeModel('acme/metered-model')).resolves.toBe(true);
  });

  test('is not free when one endpoint is priced', async () => {
    mockMetadata([
      { tag: 'a', pricing: zeroPricing },
      { tag: 'b', pricing: paidPricing },
    ]);

    await expect(isFreeModel('acme/metered-model')).resolves.toBe(false);
  });

  test('is not free when an endpoint has no pricing', async () => {
    mockMetadata([{ tag: 'a' }]);

    await expect(isFreeModel('acme/metered-model')).resolves.toBe(false);
  });

  test('is not free when the model is absent from the metadata', async () => {
    mockMetadata(undefined);

    await expect(isFreeModel('acme/metered-model')).resolves.toBe(false);
  });

  test('is not free when the model has no endpoints', async () => {
    mockMetadata([]);

    await expect(isFreeModel('acme/metered-model')).resolves.toBe(false);
  });

  test('is not free when a zero base price has a long-context override', async () => {
    mockMetadata([
      {
        tag: 'a',
        pricing: {
          ...zeroPricing,
          overrides: [{ min_prompt_tokens: 200000, prompt: '0.000001', completion: '0.000002' }],
        },
      },
    ]);

    await expect(isFreeModel('acme/metered-model')).resolves.toBe(false);
  });

  test('is not free when a zero base price has a peak tier', async () => {
    mockMetadata([
      {
        tag: 'a',
        pricing: {
          ...zeroPricing,
          overrides: [{ prompt: '0.000001', completion: '0' }],
        },
      },
    ]);

    await expect(isFreeModel('acme/metered-model')).resolves.toBe(false);
  });

  test('is not free when a zero base price has a Vercel price tier', async () => {
    mockMetadata([
      {
        tag: 'a',
        pricing: { ...zeroPricing, prompt_tiers: [{ cost: '0.000004', min: 256000 }] },
      },
    ]);

    await expect(isFreeModel('acme/metered-model')).resolves.toBe(false);
  });

  test.each([
    [
      'audio output, billed per song',
      { input_modalities: ['text'], output_modalities: ['text', 'audio'] },
    ],
    [
      'image output, billed per image',
      { input_modalities: ['text'], output_modalities: ['image'] },
    ],
    ['audio input', { input_modalities: ['text', 'audio'], output_modalities: ['text'] }],
    ['unknown input modalities', { output_modalities: ['text'] }],
    ['no architecture', null],
  ])('is not free with zero token prices and %s', async (_case, architecture) => {
    mockMetadata([{ tag: 'a', pricing: zeroPricing }], architecture);

    await expect(isFreeModel('acme/metered-model')).resolves.toBe(false);
  });

  test('is not free when Vercel also serves the model', async () => {
    mockMetadata([{ tag: 'a', pricing: zeroPricing }]);
    jest.mocked(getVercelModelsMetadataFromDatabase).mockResolvedValueOnce({
      'acme/metered-model': { id: 'acme/metered-model', name: 'Metered', endpoints: [] },
    });

    await expect(isFreeModel('acme/metered-model')).resolves.toBe(false);
  });

  test.each([
    ['a custom LLM', customLlmDefinition({ pricing })],
    ['a partner', partnerCustomLlmDefinition('acme')],
  ])('is not free when %s claims the id', async (_case, definition) => {
    await insertCustomLlmForTest('acme/metered-model', definition);
    try {
      mockMetadata([{ tag: 'a', pricing: zeroPricing }]);

      await expect(isFreeModel('acme/metered-model')).resolves.toBe(false);
    } finally {
      await deleteCustomLlmForTest('acme/metered-model');
    }
  });

  test('does not read the metadata for an id the name rules already free', async () => {
    jest.mocked(getOpenRouterModelsMetadataFromDatabase).mockClear();

    await expect(isFreeModel('acme/model:free')).resolves.toBe(true);
    expect(getOpenRouterModelsMetadataFromDatabase).not.toHaveBeenCalled();
  });
});

describe('hasBestEffortGuessDataCollectionRequirement', () => {
  beforeAll(async () => {
    await insertCustomLlmForTest('acme/custom-model');
    await insertCustomLlmForTest('acme/priced-custom-model', customLlmDefinition({ pricing }));
    await insertCustomLlmForTest(
      'acme/no-training-model',
      customLlmDefinition({ pricing, may_train_on_prompts: false })
    );
    await insertCustomLlmForTest(
      'acme/training-model',
      customLlmDefinition({ pricing, may_train_on_prompts: true })
    );
  });

  afterAll(async () => {
    await deleteCustomLlmForTest('acme/custom-model');
    await deleteCustomLlmForTest('acme/priced-custom-model');
    await deleteCustomLlmForTest('acme/no-training-model');
    await deleteCustomLlmForTest('acme/training-model');
  });

  test.each([
    ['acme/custom-model', true],
    ['acme/priced-custom-model', true],
    ['acme/training-model', true],
    ['acme/no-training-model', false],
    ['openrouter/free', true],
    ['openai/gpt-4o', false],
    ['fake-deterministic', false],
  ])('%s -> %s', async (model, expected) => {
    stubFakeLlmEnvironment('local-without-url');

    await expect(hasBestEffortGuessDataCollectionRequirement(model)).resolves.toBe(expected);
  });

  test('judges the local fake model by whether the fake LLM is enabled', async () => {
    const enabled = stubFakeLlmEnvironment('local');
    await expect(hasBestEffortGuessDataCollectionRequirement('fake-deterministic')).resolves.toBe(
      true
    );
    enabled.restore();

    stubFakeLlmEnvironment('local-without-url');
    await expect(hasBestEffortGuessDataCollectionRequirement('fake-deterministic')).resolves.toBe(
      false
    );
  });

  test.each([
    ['acme/no-training-model', { zdr: true }, true],
    ['acme/no-training-model', { data_collection: 'deny' as const }, false],
    ['acme/no-training-model', { zdr: false }, false],
    ['acme/no-training-model', undefined, false],
    ['acme/training-model', { data_collection: 'deny' as const }, true],
    ['acme/training-model', { zdr: true }, true],
    ['openrouter/free', { zdr: true }, true],
    ['openrouter/free', { data_collection: 'deny' as const }, true],
    ['openai/gpt-4o', { zdr: true }, false],
    ['openai/gpt-4o', { data_collection: 'deny' as const }, false],
  ])('isDeniedByProviderPrivacy(%s, %j) -> %s', async (model, privacy, expected) => {
    stubFakeLlmEnvironment('local-without-url');

    await expect(isDeniedByProviderPrivacy(model, privacy)).resolves.toBe(expected);
  });
});
