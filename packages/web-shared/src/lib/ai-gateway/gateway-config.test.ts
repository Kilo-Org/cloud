import { describe, test, expect } from '@jest/globals';
import {
  GatewayRoutingConfigSchema,
  GatewayConfigSchema,
  GatewayConfigInputSchema,
  GatewayOrganizationFeaturesConfigSchema,
  GatewayEnkryptLimitsConfigSchema,
  EnkryptLimitsInputSchema,
  DEFAULT_ENKRYPT_LIMITS,
  OrganizationFeaturesInputSchema,
  NOTE_MAX_LENGTH,
  VERCEL_ROUTING_OPT_OUT_MODEL_MAX_LENGTH,
  VERCEL_ROUTING_OPT_OUT_MODELS_MAX_COUNT,
} from './gateway-config';

describe('GatewayRoutingConfigSchema', () => {
  test('defaults to no model opt-outs for an empty configuration', () => {
    expect(GatewayRoutingConfigSchema.parse({})).toEqual({
      vercel_routing_opt_out_models: [],
    });
  });

  test('accepts model opt-outs', () => {
    expect(
      GatewayRoutingConfigSchema.parse({
        vercel_routing_opt_out_models: ['moonshotai/kimi-k3'],
      })
    ).toEqual({
      vercel_routing_opt_out_models: ['moonshotai/kimi-k3'],
    });
  });

  test('ignores the removed Vercel routing switch', () => {
    expect(GatewayRoutingConfigSchema.parse({ vercel_routing_enabled: false })).toEqual({
      vercel_routing_opt_out_models: [],
    });
  });
});

describe('GatewayConfigSchema', () => {
  test('defaults note to null for saved entries without the field', () => {
    const parsed = GatewayConfigSchema.parse({
      updated_at: '2026-01-01T00:00:00.000Z',
      updated_by: 'u1',
      updated_by_email: 'a@example.com',
    });
    expect(parsed.note).toBeNull();
    expect(parsed.vercel_routing_opt_out_models).toEqual([]);
  });

  test('round-trips a note', () => {
    const parsed = GatewayConfigSchema.parse({
      updated_at: '2026-01-01T00:00:00.000Z',
      updated_by: 'u1',
      updated_by_email: 'a@example.com',
      note: 'Disabling Vercel due to incident.',
    });
    expect(parsed.note).toBe('Disabling Vercel due to incident.');
  });
});

describe('saved gateway configuration compatibility', () => {
  test.each([
    { name: 'runtime routing', schema: GatewayRoutingConfigSchema },
    { name: 'admin configuration', schema: GatewayConfigSchema },
  ])('$name keeps opt-outs and drops obsolete fields from saved configurations', ({ schema }) => {
    const savedJson = JSON.stringify({
      vercel_routing_enabled: false,
      vercel_routing_percentage: 0,
      vercel_routing_percentage_free: 0,
      vercel_routing_opt_out_models: ['moonshotai/kimi-k3'],
      friendli_routing_percentage: 10,
      updated_at: '2026-01-01T00:00:00.000Z',
      updated_by: 'u1',
      updated_by_email: 'a@example.com',
      note: 'Existing routing overrides',
    });

    const parsed = schema.parse(JSON.parse(savedJson));

    expect(parsed).toMatchObject({
      vercel_routing_opt_out_models: ['moonshotai/kimi-k3'],
    });
    expect(parsed).not.toHaveProperty('vercel_routing_enabled');
    expect(parsed).not.toHaveProperty('vercel_routing_percentage');
    expect(parsed).not.toHaveProperty('vercel_routing_percentage_free');
    expect(parsed).not.toHaveProperty('friendli_routing_percentage');
  });
});

describe('GatewayConfigInputSchema', () => {
  test('accepts a note alongside the opt-outs', () => {
    expect(
      GatewayConfigInputSchema.parse({
        vercel_routing_opt_out_models: ['moonshotai/kimi-k3'],
        note: 'Rollout stable',
      })
    ).toEqual({
      vercel_routing_opt_out_models: ['moonshotai/kimi-k3'],
      note: 'Rollout stable',
    });
  });

  test('accepts a null note', () => {
    expect(
      GatewayConfigInputSchema.parse({
        vercel_routing_opt_out_models: [],
        note: null,
      })
    ).toEqual({
      vercel_routing_opt_out_models: [],
      note: null,
    });
  });

  test('rejects notes longer than the maximum', () => {
    expect(() =>
      GatewayConfigInputSchema.parse({
        vercel_routing_opt_out_models: [],
        note: 'x'.repeat(NOTE_MAX_LENGTH + 1),
      })
    ).toThrow();
  });

  test.each(['', '   ', '\t'])('rejects the blank opt-out entry %p', entry => {
    expect(() =>
      GatewayConfigInputSchema.parse({
        vercel_routing_opt_out_models: ['moonshotai/kimi-k3', entry],
        note: null,
      })
    ).toThrow();
  });

  test('rejects an opt-out entry longer than the maximum', () => {
    expect(() =>
      GatewayConfigInputSchema.parse({
        vercel_routing_opt_out_models: ['x'.repeat(VERCEL_ROUTING_OPT_OUT_MODEL_MAX_LENGTH + 1)],
        note: null,
      })
    ).toThrow();
  });

  test('accepts an opt-out entry at the maximum length', () => {
    const model = 'x'.repeat(VERCEL_ROUTING_OPT_OUT_MODEL_MAX_LENGTH);
    expect(
      GatewayConfigInputSchema.parse({
        vercel_routing_opt_out_models: [model],
        note: null,
      }).vercel_routing_opt_out_models
    ).toEqual([model]);
  });

  test('rejects more opt-out entries than the maximum count', () => {
    const models = Array.from(
      { length: VERCEL_ROUTING_OPT_OUT_MODELS_MAX_COUNT + 1 },
      (_, index) => `provider/model-${index}`
    );
    expect(() =>
      GatewayConfigInputSchema.parse({
        vercel_routing_opt_out_models: models,
        note: null,
      })
    ).toThrow();
  });

  test('trims, lowercases, and collapses duplicate opt-out entries', () => {
    const parsed = GatewayConfigInputSchema.parse({
      vercel_routing_opt_out_models: [
        '  MoonshotAI/Kimi-K3  ',
        'moonshotai/kimi-k3',
        'provider/model-b',
        'PROVIDER/MODEL-B',
      ],
      note: null,
    });
    expect(parsed.vercel_routing_opt_out_models).toEqual([
      'moonshotai/kimi-k3',
      'provider/model-b',
    ]);
  });

  test('round-trips an accepted input through the stored-config and hot-path schemas', () => {
    const input = GatewayConfigInputSchema.parse({
      vercel_routing_opt_out_models: [' MoonshotAI/Kimi-K3 ', 'moonshotai/kimi-k3', 'openai/gpt-6'],
      note: 'Holding opt-outs',
    });
    const storedJson = JSON.stringify({
      vercel_routing_opt_out_models: input.vercel_routing_opt_out_models,
      updated_at: '2026-01-01T00:00:00.000Z',
      updated_by: 'u1',
      updated_by_email: 'a@example.com',
      note: input.note,
    });

    expect(GatewayConfigSchema.parse(JSON.parse(storedJson)).vercel_routing_opt_out_models).toEqual(
      ['moonshotai/kimi-k3', 'openai/gpt-6']
    );
    expect(
      GatewayRoutingConfigSchema.parse(JSON.parse(storedJson)).vercel_routing_opt_out_models
    ).toEqual(['moonshotai/kimi-k3', 'openai/gpt-6']);
  });
});

describe('GatewayOrganizationFeaturesConfigSchema', () => {
  test('enables no feature for a configuration without organization features', () => {
    expect(GatewayOrganizationFeaturesConfigSchema.parse({}).organization_features).toEqual({
      experimental_byok: [],
      byok_private_providers: [],
      enkrypt_output_guardrail: [],
      gateway_settings: [],
      org_permission_policy: [],
    });
  });

  test('fills features missing from a saved configuration', () => {
    expect(
      GatewayOrganizationFeaturesConfigSchema.parse({
        organization_features: { experimental_byok: ['00000000-0000-4000-8000-000000000001'] },
      }).organization_features
    ).toEqual({
      experimental_byok: ['00000000-0000-4000-8000-000000000001'],
      byok_private_providers: [],
      enkrypt_output_guardrail: [],
      gateway_settings: [],
      org_permission_policy: [],
    });
  });

  test('strips removed features from saved configurations', () => {
    expect(
      GatewayOrganizationFeaturesConfigSchema.parse({
        organization_features: {
          experimental_byok: [],
          byok_private_providers: [],
          request_logs: ['00000000-0000-4000-8000-000000000001'],
        },
      }).organization_features
    ).toEqual({
      experimental_byok: [],
      byok_private_providers: [],
      enkrypt_output_guardrail: [],
      gateway_settings: [],
      org_permission_policy: [],
    });
  });
});

test('lowercases stored organization IDs', () => {
  expect(
    GatewayOrganizationFeaturesConfigSchema.parse({
      organization_features: {
        gateway_settings: ['9D278969-5453-4AE3-A51F-A8D2274A7B56'],
        enkrypt_output_guardrail: ['9D278969-5453-4AE3-A51F-A8D2274A7B56'],
      },
    }).organization_features
  ).toEqual({
    experimental_byok: [],
    byok_private_providers: [],
    enkrypt_output_guardrail: ['9d278969-5453-4ae3-a51f-a8d2274a7b56'],
    gateway_settings: ['9d278969-5453-4ae3-a51f-a8d2274a7b56'],
    org_permission_policy: [],
  });
});

describe('OrganizationFeaturesInputSchema', () => {
  test('lowercases and deduplicates organization IDs', () => {
    expect(
      OrganizationFeaturesInputSchema.parse({
        experimental_byok: [
          '9D278969-5453-4AE3-A51F-A8D2274A7B56',
          '9d278969-5453-4ae3-a51f-a8d2274a7b56',
        ],
        byok_private_providers: ['9D278969-5453-4AE3-A51F-A8D2274A7B56'],
        enkrypt_output_guardrail: ['9D278969-5453-4AE3-A51F-A8D2274A7B56'],
        gateway_settings: [],
        org_permission_policy: [
          '9D278969-5453-4AE3-A51F-A8D2274A7B56',
          '9d278969-5453-4ae3-a51f-a8d2274a7b56',
        ],
      })
    ).toEqual({
      experimental_byok: ['9d278969-5453-4ae3-a51f-a8d2274a7b56'],
      byok_private_providers: ['9d278969-5453-4ae3-a51f-a8d2274a7b56'],
      enkrypt_output_guardrail: ['9d278969-5453-4ae3-a51f-a8d2274a7b56'],
      gateway_settings: [],
      org_permission_policy: ['9d278969-5453-4ae3-a51f-a8d2274a7b56'],
    });
  });

  test('rejects an entry that is not an organization ID', () => {
    expect(
      OrganizationFeaturesInputSchema.safeParse({
        experimental_byok: ['kilo'],
        byok_private_providers: [],
        enkrypt_output_guardrail: [],
        gateway_settings: [],
        org_permission_policy: [],
      }).success
    ).toBe(false);
  });
});

describe('GatewayEnkryptLimitsConfigSchema', () => {
  test('defaults to 1,000 calls per minute, a 60-second timeout and 100,000-character scans', () => {
    expect(GatewayEnkryptLimitsConfigSchema.parse({}).enkrypt).toEqual({
      calls_per_minute: 1_000,
      timeout_ms: 60_000,
      max_scan_characters: 100_000,
    });
    expect(DEFAULT_ENKRYPT_LIMITS).toEqual(GatewayEnkryptLimitsConfigSchema.parse({}).enkrypt);
  });

  test('reads stored limits, and an invalid one as its default', () => {
    expect(
      GatewayEnkryptLimitsConfigSchema.parse({
        enkrypt: {
          calls_per_minute: 50,
          timeout_ms: 0,
          max_scan_characters: 'x',
        },
      }).enkrypt
    ).toEqual({
      calls_per_minute: 50,
      timeout_ms: 60_000,
      max_scan_characters: 100_000,
    });
    expect(GatewayEnkryptLimitsConfigSchema.parse({ enkrypt: 'x' }).enkrypt).toEqual(
      DEFAULT_ENKRYPT_LIMITS
    );
  });
});

describe('EnkryptLimitsInputSchema', () => {
  test('accepts limits within bounds', () => {
    const limits = {
      calls_per_minute: 1,
      timeout_ms: 1_000,
      max_scan_characters: 20_000,
    };
    expect(EnkryptLimitsInputSchema.parse(limits)).toEqual(limits);
  });

  test.each([
    { calls_per_minute: 0 },
    { calls_per_minute: 1.5 },
    { timeout_ms: 999 },
    { timeout_ms: 300_001 },
    { max_scan_characters: 19_999 },
  ])('rejects %o', override => {
    expect(
      EnkryptLimitsInputSchema.safeParse({
        ...DEFAULT_ENKRYPT_LIMITS,
        ...override,
      }).success
    ).toBe(false);
  });
});
