import { describe, expect, it } from '@jest/globals';
import {
  OpenRouterClientModelsResponseSchema,
  type OpenRouterClientModelsResponse,
} from '@kilocode/app-shared/model-variants';

import {
  OpenRouterModelsResponseSchema,
  OpenRouterProvidersResponseSchema,
  type OpenRouterModelsResponse,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';

const serverModel = {
  id: 'vendor/model',
  name: 'Vendor: Model',
  created: 1700000000,
  description: 'A test model',
  preferredIndex: 1,
  isFree: false,
  mayTrainOnYourPrompts: true,
  hasUserByokAvailable: true,
  isCustomLlm: false,
  autoRouting: { models: ['vendor/other'] },
  terminalBench: { overallScore: 1, avgAttemptCostUsd: 2 },
  enkrypt: undefined,
  opencode: {
    ai_sdk_provider: 'anthropic' as const,
    reasoning_options: [{ type: 'effort' as const, values: ['low' as const] }],
    variants: { deep: { reasoning: { effort: 'high' as const } } },
  },
  alias_target: 'vendor/target',
  inference_provider_ids: ['openrouter'],
  retires_on: '2026-07-01',
  architecture: {
    modality: 'text+image->text',
    input_modalities: ['text', 'image'],
    output_modalities: ['text'],
    tokenizer: 'Other',
  },
  top_provider: { is_moderated: false, context_length: 128000 },
  pricing: {
    prompt: '0.000001',
    completion: '0.000002',
    image: '0.00001',
    input_cache_read: '0.0000005',
    input_cache_write: '0.0000006',
    discount: 0.5,
  },
  context_length: 128000,
  per_request_limits: null,
  supported_parameters: ['tools'],
  expiration_date: null,
};

describe('server provider catalog schema', () => {
  it('keeps the canonical provider metadata fields', () => {
    const provider = {
      name: 'Mistral',
      displayName: 'Mistral',
      slug: 'mistral',
      baseUrl: 'https://api.mistral.ai/v1',
      dataPolicy: {
        training: false,
        retainsPrompts: true,
        canPublish: false,
        termsOfServiceURL: 'https://mistral.ai/terms',
        privacyPolicyURL: 'https://mistral.ai/privacy',
      },
      headquarters: 'FR',
      datacenters: ['Paris'],
      hasChatCompletions: true,
      hasCompletions: false,
      adapterName: 'mistral-adapter',
      statusPageUrl: 'https://status.mistral.ai',
      ignoredProviderModels: ['mistral/ignored'],
    };

    expect(OpenRouterProvidersResponseSchema.parse({ data: [provider] }).data[0]).toEqual(provider);
  });
});

describe('server model catalog schema', () => {
  it('keeps server-required fields strict', () => {
    expect(() =>
      OpenRouterModelsResponseSchema.parse({ data: [{ ...serverModel, created: undefined }] })
    ).toThrow();
    expect(() =>
      OpenRouterModelsResponseSchema.parse({
        data: [{ ...serverModel, pricing: { completion: '0.000002' } }],
      })
    ).toThrow();
    expect(() =>
      OpenRouterModelsResponseSchema.parse({ data: [{ ...serverModel, architecture: undefined }] })
    ).toThrow();
  });

  it('rejects a malformed retires_on on the server', () => {
    expect(() =>
      OpenRouterModelsResponseSchema.parse({ data: [{ ...serverModel, retires_on: 42 }] })
    ).toThrow();
    expect(() =>
      OpenRouterModelsResponseSchema.parse({ data: [{ ...serverModel, retires_on: null }] })
    ).toThrow();
  });

  it('server responses are assignable to and parseable by the shared client schema', () => {
    const server: OpenRouterModelsResponse = OpenRouterModelsResponseSchema.parse({
      data: [serverModel],
    });
    const clientInput: OpenRouterClientModelsResponse = server;
    const client = OpenRouterClientModelsResponseSchema.parse(clientInput);
    const clientEntry = client.data[0]!;

    expect({
      id: clientEntry.id,
      name: clientEntry.name,
      preferredIndex: clientEntry.preferredIndex,
      isFree: clientEntry.isFree,
      mayTrainOnYourPrompts: clientEntry.mayTrainOnYourPrompts,
      hasUserByokAvailable: clientEntry.hasUserByokAvailable,
      context_length: clientEntry.context_length,
      pricing: clientEntry.pricing,
      supported_parameters: clientEntry.supported_parameters,
      opencode: clientEntry.opencode,
      architecture: clientEntry.architecture,
      retires_on: clientEntry.retires_on,
    }).toStrictEqual({
      id: 'vendor/model',
      name: 'Vendor: Model',
      preferredIndex: 1,
      isFree: false,
      mayTrainOnYourPrompts: true,
      hasUserByokAvailable: true,
      context_length: 128000,
      pricing: {
        prompt: '0.000001',
        completion: '0.000002',
        input_cache_read: '0.0000005',
        input_cache_write: '0.0000006',
      },
      supported_parameters: ['tools'],
      opencode: {
        variants: { deep: { reasoning: { effort: 'high' } } },
        reasoning_options: [{ type: 'effort', values: ['low'] }],
        ai_sdk_provider: 'anthropic',
      },
      architecture: {
        input_modalities: ['text', 'image'],
      },
      retires_on: '2026-07-01',
    });
  });
});
