import { describe, expect, it } from '@jest/globals';
import {
  OpenRouterClientModelsResponseSchema,
  type OpenRouterClientModelsResponse,
} from '@kilocode/app-shared/model-variants';

import {
  OpenRouterModelsResponseSchema,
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

  it('server responses are assignable to and parseable by the shared client schema', () => {
    const server: OpenRouterModelsResponse = OpenRouterModelsResponseSchema.parse({
      data: [serverModel],
    });
    const clientInput: OpenRouterClientModelsResponse = server;
    const client = OpenRouterClientModelsResponseSchema.parse(clientInput);
    const serverEntry = server.data[0]!;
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
    }).toEqual({
      id: serverEntry.id,
      name: serverEntry.name,
      preferredIndex: serverEntry.preferredIndex,
      isFree: serverEntry.isFree,
      mayTrainOnYourPrompts: serverEntry.mayTrainOnYourPrompts,
      hasUserByokAvailable: serverEntry.hasUserByokAvailable,
      context_length: serverEntry.context_length,
      pricing: {
        prompt: serverEntry.pricing.prompt,
        completion: serverEntry.pricing.completion,
        input_cache_read: serverEntry.pricing.input_cache_read,
        input_cache_write: serverEntry.pricing.input_cache_write,
      },
      supported_parameters: serverEntry.supported_parameters,
      opencode: {
        variants: serverEntry.opencode?.variants,
        reasoning_options: serverEntry.opencode?.reasoning_options,
        ai_sdk_provider: serverEntry.opencode?.ai_sdk_provider,
      },
      architecture: {
        input_modalities: serverEntry.architecture.input_modalities,
      },
      retires_on: serverEntry.retires_on,
    });
  });
});
