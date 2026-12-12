/**
 * `getAvailableModelsForOrganization` with the real gateway-settings eligibility logic
 * (`kiloRouteIneligibleCandidates`, `canRouteToVercel`, `canRouteToVercelInRegion`,
 * `mapModelIdToVercel`, `resolveModelProviderAccess`, the gateway models cache projections and
 * the custom LLM catalog). Only the data boundary is mocked: the stored Vercel model list, the
 * `ai_gateway_config` and `custom_llm2` rows, the organization policy context and the organization
 * features. `organization-models.test.ts` mocks `kiloRouteIneligibleCandidates`, so it cannot
 * catch the two disagreeing.
 */
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { getTableName } from 'drizzle-orm';
import type { Organization } from '@kilocode/db/schema';
import type { CustomLlmDefinition } from '@kilocode/db/schema-types';
import type {
  OpenRouterCatalogModel,
  OpenRouterModelsResponse,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import type { OrganizationFeatures } from '@kilocode/web-shared/lib/ai-gateway/gateway-config';
import type {
  GatewayModelsSource,
  ListedGatewayModel,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import type { Provider } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import type * as ByokOnlyProvidersHelper from '@kilocode/web-shared/tests/helpers/byok-only-providers.helper';
import type {
  OrganizationGroupPolicyContext,
  OrganizationPolicySubject,
} from './organization-group-policy-context.server';
import type * as Producer from './organization-models';

const NO_FEATURES: OrganizationFeatures = {
  byok_private_providers: [],
  gateway_settings: [],
  org_permission_policy: [],
};
const IN_FEATURE: OrganizationFeatures = { ...NO_FEATURES, gateway_settings: ['fixture-org'] };

type CustomLlmFixture = { publicId: string; definition: CustomLlmDefinition };

let mockContext: OrganizationGroupPolicyContext;
let mockCatalog: OpenRouterModelsResponse;
let mockFeatures: OrganizationFeatures = NO_FEATURES;
let mockAutoEnabled = false;
let mockColdDefault = false;
let mockRefreshFailed = false;
let mockVercelList: ListedGatewayModel[] | null = null;
let mockVercelOverrides: unknown = null;
let mockCustomLlms: CustomLlmFixture[] = [];
let mockUserByokModelIds: ReadonlySet<string> = new Set();

const mockPolicy = { policyRevision: 1, memberGrant: { mode: 'unrestricted' as const } };

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {},
  readDb: {
    select: () => ({
      from: (table: Parameters<typeof getTableName>[0]) =>
        getTableName(table) === 'custom_llm2'
          ? Promise.resolve(
              mockCustomLlms.map(({ publicId, definition }) => ({
                public_id: publicId,
                definition,
                encrypted_api_key: 'encrypted',
              }))
            )
          : {
              where: async () => [
                {
                  config: jest.requireActual<typeof ByokOnlyProvidersHelper>(
                    '@kilocode/web-shared/tests/helpers/byok-only-providers.helper'
                  ).TEST_BYOK_ONLY_PROVIDERS_CONFIG,
                  overrides: mockVercelOverrides,
                },
              ],
            },
    }),
  },
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata', () => ({
  ...jest.requireActual<object>(
    '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata'
  ),
  readStoredGatewayModels: async (gateway: Provider, _source: GatewayModelsSource) =>
    gateway.type === 'vercel' ? mockVercelList : null,
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-llm/listAvailableCustomLlms', () => ({
  listAvailableCustomLlms: async () =>
    mockCustomLlms.map(({ publicId }) => catalogModel(publicId, { isCustomLlm: true })),
}));
jest.mock('@kilocode/web-shared/lib/config.server', () => ({}));
jest.mock('@kilocode/web-shared/lib/model-stats/enkrypt', () => ({
  getEnkryptBenchmarks: async () => ({}),
  publishEnkryptModels: (models: unknown) => models,
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/openrouter', () => ({
  getEnhancedOpenRouterModels: async () => mockCatalog,
  buildAutoModelCatalogEntry: () => catalogModel('kilo-auto/org'),
}));
jest.mock(
  '@kilocode/web-shared/lib/organizations/organization-group-policy-context.server',
  () => ({ getOrganizationGroupPolicyContext: async () => mockContext })
);
jest.mock(
  '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server',
  () => ({
    ...jest.requireActual<object>(
      '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server'
    ),
    evaluateEffectiveModelAccessPolicy: () => mockPolicy,
    getEffectiveModelDecision: async () => ({ allowed: true }),
  })
);
jest.mock('@kilocode/web-shared/lib/organizations/organization-auto-model', () => ({
  isOrganizationAutoEnabled: () => mockAutoEnabled,
}));
jest.mock('@kilocode/web-shared/lib/organizations/non-trial-enterprise', () => ({
  isNonTrialEnterpriseOrganization: async () => false,
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/organization-features', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/ai-gateway/organization-features'),
  getRuntimeOrganizationFeatures: async () => mockFeatures,
  organizationFeaturesServedColdDefault: () => mockColdDefault,
  organizationFeaturesRefreshFailed: () => mockRefreshFailed,
}));
jest.mock(
  '@kilocode/web-shared/lib/ai-gateway/byok/organization-inference-provider-user-byok',
  () => ({ getAllowedDirectByokCatalogServing: async () => new Map() })
);
jest.mock('@kilocode/web-shared/lib/ai-gateway/byok', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/ai-gateway/byok'),
  getEnabledByokProviders: async () => [],
  addDirectByokCatalogAvailability: (models: OpenRouterCatalogModel[]) => models,
  addUserByokAvailability: async (models: OpenRouterCatalogModel[]) =>
    models.map(model => ({ ...model, hasUserByokAvailable: mockUserByokModelIds.has(model.id) })),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/direct-byok', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/ai-gateway/providers/direct-byok'),
  getDirectByokModels: async () => [],
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing'),
  tagOpenAiChatGptByokModels: async (_owner: unknown, models: OpenRouterCatalogModel[]) => models,
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/claude-billing/byok-models', () => ({
  tagClaudeBillingByokModels: async (_owner: unknown, models: OpenRouterCatalogModel[]) => models,
}));

const subject: OrganizationPolicySubject = { type: 'member', kiloUserId: 'fixture-user' };
const checkedAt = '2026-09-01T00:00:00.000Z';

function catalogModel(
  id: string,
  overrides: Partial<OpenRouterCatalogModel> = {}
): OpenRouterCatalogModel {
  return {
    id,
    name: id,
    created: 0,
    description: 'Fixture model',
    architecture: { input_modalities: ['text'], output_modalities: ['text'], tokenizer: 'fixture' },
    top_provider: { is_moderated: false },
    pricing: { prompt: '0.01', completion: '0.02' },
    context_length: 1000,
    mayTrainOnYourPrompts: false,
    ...overrides,
  };
}

function organization(): Organization {
  return {
    id: 'fixture-org',
    name: 'Fixture organization',
    created_at: checkedAt,
    updated_at: checkedAt,
    microdollars_used: 0,
    microdollars_balance: 0,
    total_microdollars_acquired: 0,
    next_credit_expiration_at: null,
    stripe_customer_id: null,
    auto_top_up_enabled: false,
    settings: {},
    seat_count: 0,
    require_seats: false,
    created_by_kilo_user_id: null,
    deleted_at: null,
    sso_domain: null,
    parent_organization_id: null,
    plan: 'enterprise',
    free_trial_end_at: null,
    company_domain: null,
    directory_id: null,
    directory_group_id: null,
    directory_idp_id: null,
    directory_adopted_at: null,
    external_org_id: null,
    anthropic_user_profile_id: null,
    organization_numeric_id: 1,
  };
}

/** A Vercel language model as the stored list and endpoints rows describe it in production. */
function vercelModel(id: string, endpoints: ListedGatewayModel['endpoints']): ListedGatewayModel {
  return { model: { id, name: id, type: 'language' }, endpoints };
}

function vercelEndpoint(providerName: string, geoRegions: string[]) {
  return {
    provider_name: providerName,
    inference_regions: geoRegions.map(geo_region => ({ geo_region })),
  };
}

// The stored list is rejected as truncated below 100 models with usable endpoints.
const fillerModels = Array.from({ length: 100 }, (_, index) =>
  vercelModel(`filler/model-${index}`, [vercelEndpoint('fixture', ['us'])])
);

function customLlm(publicId: string, baseUrl: string): CustomLlmFixture {
  return {
    publicId,
    definition: {
      display_name: publicId,
      base_url: baseUrl,
      context_length: 1000,
      max_completion_tokens: 100,
      organization_ids: [],
    },
  };
}

const EU_MODEL = 'vendor/eu-model';
const US_MODEL = 'vendor/us-model';
const UNLISTED_MODEL = 'vendor/unlisted-model';
const BYOK_US_MODEL = 'vendor/byok-us-model';
// Vercel spells the `z-ai` prefix `zai`, so only the real id mapping finds this model.
const PREFIXED_EU_MODEL = 'z-ai/prefixed-eu-model';
// An admin override maps this model to a differently named Vercel model.
const OVERRIDDEN_EU_MODEL = 'vendor/overridden-model';
const PRIVATE_CUSTOM_LLM = 'kilo-internal/private-custom';
const OPENROUTER_CUSTOM_LLM = 'kilo-internal/openrouter-custom';

const CATALOG_IDS = [
  EU_MODEL,
  US_MODEL,
  UNLISTED_MODEL,
  BYOK_US_MODEL,
  PREFIXED_EU_MODEL,
  OVERRIDDEN_EU_MODEL,
];

let producer: typeof Producer;

beforeEach(async () => {
  jest.resetModules();
  mockColdDefault = false;
  mockRefreshFailed = false;
  mockFeatures = IN_FEATURE;
  mockAutoEnabled = true;
  mockContext = {
    organization: organization(),
    defaultPolicies: [],
    groups: [],
    policyRevision: 1,
  };
  mockCatalog = { data: CATALOG_IDS.map(id => catalogModel(id)) };
  mockVercelList = [
    ...fillerModels,
    vercelModel(EU_MODEL, [vercelEndpoint('anthropic', ['us']), vercelEndpoint('bedrock', ['eu'])]),
    vercelModel(US_MODEL, [vercelEndpoint('anthropic', ['us']), vercelEndpoint('vertex', ['us'])]),
    vercelModel(BYOK_US_MODEL, [vercelEndpoint('anthropic', ['us'])]),
    vercelModel('zai/prefixed-eu-model', [vercelEndpoint('zai', ['eu'])]),
    vercelModel('vendor/overridden-model-v2', [vercelEndpoint('bedrock', ['eu'])]),
  ];
  mockVercelOverrides = {
    overrides: [
      { openrouter_model_id: OVERRIDDEN_EU_MODEL, vercel_model_id: 'vendor/overridden-model-v2' },
    ],
  };
  mockCustomLlms = [
    customLlm(PRIVATE_CUSTOM_LLM, 'https://llm.example.com/v1'),
    customLlm(OPENROUTER_CUSTOM_LLM, 'https://openrouter.ai/api/v1'),
  ];
  mockUserByokModelIds = new Set([BYOK_US_MODEL]);
  jest.spyOn(console, 'debug').mockImplementation(() => {});
  producer = await import('./organization-models');
});

afterEach(() => {
  jest.restoreAllMocks();
});

async function listedModelIds(): Promise<string[]> {
  const result = await producer.getAvailableModelsForOrganization(
    'fixture-org',
    subject,
    'member',
    { countryCode: null }
  );
  return result.data.map(model => model.id).sort();
}

const UNFILTERED_IDS = [
  ...CATALOG_IDS,
  'kilo-auto/org',
  PRIVATE_CUSTOM_LLM,
  OPENROUTER_CUSTOM_LLM,
].sort();

describe('getAvailableModelsForOrganization with the real gateway settings eligibility', () => {
  describe('with an inference region', () => {
    beforeEach(() => {
      mockContext.organization.settings = { data_region: 'eu' };
    });

    it('keeps the models Vercel serves in the region, and those a key serves, and drops the rest', async () => {
      expect(await listedModelIds()).toEqual(
        [
          EU_MODEL,
          PREFIXED_EU_MODEL,
          OVERRIDDEN_EU_MODEL,
          // The caller's own key serves it, and the settings exempt keys.
          BYOK_US_MODEL,
          'kilo-auto/org',
        ].sort()
      );
    });

    it('drops a model Vercel serves only outside the region', async () => {
      expect(await listedModelIds()).not.toContain(US_MODEL);
    });

    it('drops a model Vercel does not list', async () => {
      expect(await listedModelIds()).not.toContain(UNLISTED_MODEL);
    });

    it('drops a model Vercel serves only outside the region when no key serves it', async () => {
      mockUserByokModelIds = new Set();
      expect(await listedModelIds()).not.toContain(BYOK_US_MODEL);
    });

    it('drops custom LLMs, since their route never pins a region', async () => {
      const ids = await listedModelIds();
      expect(ids).not.toContain(PRIVATE_CUSTOM_LLM);
      expect(ids).not.toContain(OPENROUTER_CUSTOM_LLM);
    });

    it('keeps kilo-auto/org', async () => {
      expect(await listedModelIds()).toContain('kilo-auto/org');
    });
  });

  describe('with OpenRouter off and no region', () => {
    beforeEach(() => {
      mockContext.organization.settings = { disable_openrouter: true };
    });

    it('keeps every model Vercel lists, wherever it serves it', async () => {
      expect(await listedModelIds()).toEqual(
        [
          EU_MODEL,
          US_MODEL,
          BYOK_US_MODEL,
          PREFIXED_EU_MODEL,
          OVERRIDDEN_EU_MODEL,
          'kilo-auto/org',
          // Its upstream is not on OpenRouter's domain.
          PRIVATE_CUSTOM_LLM,
        ].sort()
      );
    });

    it('drops a model Vercel does not list', async () => {
      expect(await listedModelIds()).not.toContain(UNLISTED_MODEL);
    });

    it('drops a custom LLM whose upstream is on OpenRouter', async () => {
      expect(await listedModelIds()).not.toContain(OPENROUTER_CUSTOM_LLM);
    });
  });

  it.each([
    ['an inference region', { data_region: 'eu' }],
    ['OpenRouter off', { disable_openrouter: true }],
  ] as const)(
    'drops nothing while the stored Vercel model list is unavailable (%s)',
    async (_name, settings) => {
      mockContext.organization.settings = settings;
      mockVercelList = null;

      expect(await listedModelIds()).toEqual(UNFILTERED_IDS);
    }
  );

  it.each([
    ['an inference region', { data_region: 'eu' }],
    ['OpenRouter off', { disable_openrouter: true }],
  ] as const)(
    'drops nothing when the organization is not in the gateway_settings feature (%s)',
    async (_name, settings) => {
      mockContext.organization.settings = settings;
      mockFeatures = NO_FEATURES;

      expect(await listedModelIds()).toEqual(UNFILTERED_IDS);
    }
  );

  it('drops nothing when the organization leaves OpenRouter on and sets no region', async () => {
    expect(await listedModelIds()).toEqual(UNFILTERED_IDS);
  });

  it('fails closed when features served the cold default for a restricted organization', async () => {
    mockContext.organization.settings = { data_region: 'eu' };
    mockFeatures = NO_FEATURES;
    mockColdDefault = true;

    await expect(listedModelIds()).rejects.toMatchObject({
      name: 'OrganizationFeaturesUnavailableError',
    });
  });
});
