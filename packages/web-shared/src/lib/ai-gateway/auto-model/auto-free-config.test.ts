import { beforeEach, describe, expect, it } from '@jest/globals';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { ai_gateway_config } from '@kilocode/db/schema';
import type { AutoFreeConfig, CustomLlmDefinition } from '@kilocode/db/schema-types';
import type { CustomLlm } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import {
  customLlmDefinition,
  publicCustomLlmDefinition,
} from '@kilocode/web-shared/tests/helpers/custom-llm.helper';
import {
  getIneligibleAutoFreeModelIds,
  isAutoFreeEligibleModelId,
  readConfiguredAutoFreeModels,
} from './auto-free-config';

beforeEach(async () => {
  await cleanupDbForTest();
});

describe('readConfiguredAutoFreeModels', () => {
  it('returns null when no row exists', async () => {
    expect(await readConfiguredAutoFreeModels()).toBeNull();
  });

  it('returns null when no auto-free config is stored', async () => {
    await db.insert(ai_gateway_config).values({ config: {} });
    expect(await readConfiguredAutoFreeModels()).toBeNull();
  });

  it('returns null when the stored config is invalid', async () => {
    await db.insert(ai_gateway_config).values({
      auto_free: { models: [{ model: 'test/model:free' }] } as unknown as AutoFreeConfig,
    });
    expect(await readConfiguredAutoFreeModels()).toBeNull();
  });

  it('returns the stored models', async () => {
    const config: AutoFreeConfig = {
      models: [
        { model: 'test/model:free', weight: 2, reasoning: { enabled: true, effort: 'low' } },
      ],
    };
    await db.insert(ai_gateway_config).values({ auto_free: config });
    expect(await readConfiguredAutoFreeModels()).toEqual(config.models);
  });
});

describe('isAutoFreeEligibleModelId', () => {
  it.each([
    ['openrouter/free', true],
    ['poolside/laguna-s-2.1:free', true],
    ['stealth/space-bunny-alpha', true],
    ['provider/paid-model', false],
    ['kilo-auto/free', false],
    ['anthropic/claude-sonnet-4:free', true],
    ['openai/gpt-oss-120b:free', true],
    ['openai/gpt-5:free', true],
  ])('%s -> %s', async (model, expected) => {
    await expect(isAutoFreeEligibleModelId(model, undefined)).resolves.toBe(expected);
  });

  function customLlm(definition: CustomLlmDefinition, publicId = 'acme/model-free'): CustomLlm {
    return { public_id: publicId, definition, encrypted_api_key: null };
  }

  it.each([
    ['a public custom LLM', publicCustomLlmDefinition(['acme']), true],
    [
      'a public custom LLM that lists Chat Completions',
      publicCustomLlmDefinition(['acme'], { api_kinds: ['messages', 'chat_completions'] }),
      true,
    ],
    [
      'a public custom LLM without Chat Completions',
      publicCustomLlmDefinition(['acme'], {
        api_kinds: ['messages'],
        opencode_settings: { ai_sdk_provider: 'anthropic' },
      }),
      false,
    ],
    [
      'a public custom LLM that speaks Responses by default',
      publicCustomLlmDefinition(['acme'], { opencode_settings: { ai_sdk_provider: 'openai' } }),
      false,
    ],
    ['a private custom LLM', customLlmDefinition(), false],
    [
      'a public custom LLM that requires authentication',
      publicCustomLlmDefinition(['acme'], {
        public: {
          inference_providers: ['acme'],
          description: 'A public custom LLM',
          require_authentication: true,
        },
      }),
      false,
    ],
    [
      'a public custom LLM that requires data consent',
      publicCustomLlmDefinition(['acme'], {
        public: {
          inference_providers: ['acme'],
          description: 'A public custom LLM',
          require_data_consent: true,
        },
      }),
      false,
    ],
    [
      'a public custom LLM with a country deny list',
      publicCustomLlmDefinition(['acme'], { country_deny_list: ['CU'] }),
      false,
    ],
    [
      'a public custom LLM with an empty country deny list',
      publicCustomLlmDefinition(['acme'], { country_deny_list: [] }),
      true,
    ],
  ])('%s', async (_name, definition, expected) => {
    await expect(isAutoFreeEligibleModelId('acme/model-free', customLlm(definition))).resolves.toBe(
      expected
    );
  });

  it('rejects a public custom LLM whose id is not free', async () => {
    await expect(
      isAutoFreeEligibleModelId(
        'acme/model',
        customLlm(publicCustomLlmDefinition(['acme']), 'acme/model')
      )
    ).resolves.toBe(false);
  });
});

describe('getIneligibleAutoFreeModelIds', () => {
  it('accepts public custom LLMs and rejects private ones', async () => {
    const customLlms: CustomLlm[] = [
      {
        public_id: 'Acme/Public-free',
        definition: publicCustomLlmDefinition(['acme']),
        encrypted_api_key: null,
      },
      {
        public_id: 'acme/private-free',
        definition: customLlmDefinition(),
        encrypted_api_key: null,
      },
    ];

    await expect(
      getIneligibleAutoFreeModelIds(
        {
          models: ['acme/public-free', 'acme/private-free', 'provider/paid-model'].map(model => ({
            model,
            weight: 1,
            reasoning: {},
          })),
        },
        customLlms
      )
    ).resolves.toEqual(['acme/private-free', 'provider/paid-model']);
  });
});
