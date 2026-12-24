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
  const provider = {
    name: 'Anthropic',
    displayName: 'Anthropic',
    slug: 'anthropic',
    headquarters: 'US',
    datacenters: ['us-east-1'],
    dataPolicy: {
      training: false,
      retainsPrompts: true,
      canPublish: false,
      termsOfServiceURL: 'https://www.anthropic.com/legal/commercial-terms',
      privacyPolicyURL: 'https://www.anthropic.com/legal/privacy',
    },
    icon: {
      url: 'https://example.test/icon.svg',
      className: 'rounded-sm',
      treatment: 'light',
      darkUrl: 'https://example.test/icon-dark.svg',
    },
    byokOnly: true,
    models: [],
  };

  it('preserves canonical provider metadata and strips snapshot-only models', () => {
    const parsed = OpenRouterProvidersResponseSchema.parse({ data: [provider] });
    const entry = parsed.data[0]!;

    expect(entry.icon).toStrictEqual(provider.icon);
    expect(entry.byokOnly).toBe(true);
    expect(entry.headquarters).toBe('US');
    expect(entry.datacenters).toEqual(['us-east-1']);
    expect(entry.dataPolicy).toStrictEqual(provider.dataPolicy);
    expect(entry).not.toHaveProperty('models');
  });

  it('accepts optional upstream provider fields for backward compatibility', () => {
    const parsed = OpenRouterProvidersResponseSchema.parse({
      data: [
        {
          name: 'Upstream',
          displayName: 'Upstream',
          slug: 'upstream',
          icon: { url: 'https://example.test/icon.svg' },
          dataPolicy: { termsOfServiceURL: 'https://example.test/terms' },
          statusPageUrl: null,
        },
      ],
    });

    expect(parsed.data[0]!.icon).toStrictEqual({ url: 'https://example.test/icon.svg' });
    expect(parsed.data[0]!.dataPolicy).toStrictEqual({
      termsOfServiceURL: 'https://example.test/terms',
    });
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
