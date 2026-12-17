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
  OrganizationFeaturesCompatibleInputSchema,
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
      byok_private_providers: [],
      org_permission_policy: [],
      code_review_memory_preview: [],
    });
  });

  test('fills features missing from a saved configuration', () => {
    expect(
      GatewayOrganizationFeaturesConfigSchema.parse({
        organization_features: { byok_private_providers: ['00000000-0000-4000-8000-000000000001'] },
      }).organization_features
    ).toEqual({
      byok_private_providers: ['00000000-0000-4000-8000-000000000001'],
      org_permission_policy: [],
      code_review_memory_preview: [],
    });
  });

  test('strips removed features from saved configurations', () => {
    expect(
      GatewayOrganizationFeaturesConfigSchema.parse({
        organization_features: {
          byok_private_providers: ['00000000-0000-4000-8000-000000000002'],
          enkrypt_output_guardrail: ['00000000-0000-4000-8000-000000000001'],
          experimental_byok: ['00000000-0000-4000-8000-000000000001'],
          gateway_settings: ['00000000-0000-4000-8000-000000000001'],
          org_permission_policy: ['00000000-0000-4000-8000-000000000003'],
          request_logs: ['00000000-0000-4000-8000-000000000001'],
        },
      }).organization_features
    ).toEqual({
      byok_private_providers: ['00000000-0000-4000-8000-000000000002'],
      org_permission_policy: ['00000000-0000-4000-8000-000000000003'],
      code_review_memory_preview: [],
    });
  });
});

test('lowercases stored organization IDs', () => {
  expect(
    GatewayOrganizationFeaturesConfigSchema.parse({
      organization_features: {
        byok_private_providers: ['AAAAAAAA-1111-4111-8111-111111111111'],
        org_permission_policy: ['AAAAAAAA-1111-4111-8111-111111111111'],
        code_review_memory_preview: ['AAAAAAAA-1111-4111-8111-111111111111'],
      },
    }).organization_features
  ).toEqual({
    byok_private_providers: ['aaaaaaaa-1111-4111-8111-111111111111'],
    org_permission_policy: ['aaaaaaaa-1111-4111-8111-111111111111'],
    code_review_memory_preview: ['aaaaaaaa-1111-4111-8111-111111111111'],
  });
});

describe('OrganizationFeaturesInputSchema', () => {
  test('lowercases and deduplicates organization IDs', () => {
    expect(
      OrganizationFeaturesInputSchema.parse({
        byok_private_providers: [
          'AAAAAAAA-1111-4111-8111-111111111111',
          'aaaaaaaa-1111-4111-8111-111111111111',
        ],
        org_permission_policy: [
          'AAAAAAAA-1111-4111-8111-111111111111',
          'aaaaaaaa-1111-4111-8111-111111111111',
        ],
        code_review_memory_preview: [
          'AAAAAAAA-1111-4111-8111-111111111111',
          'aaaaaaaa-1111-4111-8111-111111111111',
        ],
      })
    ).toEqual({
      byok_private_providers: ['aaaaaaaa-1111-4111-8111-111111111111'],
      org_permission_policy: ['aaaaaaaa-1111-4111-8111-111111111111'],
      code_review_memory_preview: ['aaaaaaaa-1111-4111-8111-111111111111'],
    });
  });

  test('rejects an entry that is not an organization ID', () => {
    expect(
      OrganizationFeaturesInputSchema.safeParse({
        byok_private_providers: ['kilo'],
        org_permission_policy: [],
        code_review_memory_preview: [],
      }).success
    ).toBe(false);
  });

  test('accepts a compatible input that omits the new feature list', () => {
    const organizationId = 'aaaaaaaa-1111-4111-8111-111111111111';
    expect(
      OrganizationFeaturesCompatibleInputSchema.parse({
        byok_private_providers: [organizationId],
        org_permission_policy: [],
      })
    ).toEqual({
      byok_private_providers: [organizationId],
      org_permission_policy: [],
    });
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
