import { afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import type { Organization } from '@kilocode/db/schema';
import type { EnkryptBenchmark } from '@kilocode/db/schema-types';
import type {
  OpenRouterCatalogModel,
  OpenRouterModelsResponse,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import type {
  DirectByokCatalogServing,
  DirectByokCatalogServingKey,
  EnabledByokProvider,
} from '@kilocode/web-shared/lib/ai-gateway/byok';
import type { DirectByokModelListing } from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import type {
  OrganizationGroupPolicyContext,
  OrganizationPolicySubject,
} from './organization-group-policy-context.server';
import type * as Producer from './organization-models';
import type * as Cache from '@kilocode/web-shared/lib/model-stats/model-stats-cache';
import type * as Enkrypt from '@kilocode/web-shared/lib/model-stats/enkrypt';
import type * as Drizzle from '@kilocode/web-shared/lib/drizzle';
import type * as ByokOnlyProvidersHelper from '@kilocode/web-shared/tests/helpers/byok-only-providers.helper';
import type { GatewaySettingsRouting } from '@kilocode/web-shared/lib/ai-gateway/gateway-settings-candidates';
import type { OrganizationModelAudience } from '@kilocode/app-shared/organizations';
import { fingerprintEnkryptScore } from '@kilocode/web-shared/lib/model-stats/enkrypt-fingerprint';

let mockAutoEnabled = false;
let mockContext: OrganizationGroupPolicyContext;
let mockCatalog: OpenRouterModelsResponse & { fixtureCatalogMarker: string };
type CatalogRow = {
  openrouterId: string;
  isActive: boolean | null;
  isStealth: boolean;
  enkrypt: unknown;
  terminalBench: unknown;
  verification: unknown;
};
const mockReadRows = jest.fn<Promise<CatalogRow[]>, []>();
const mockReplicaRows = jest.fn<Promise<CatalogRow[]>, []>();
const mockReplicaSelect = jest.fn(() => ({
  from: () => ({ orderBy: mockReplicaRows, leftJoin: () => ({ orderBy: mockReplicaRows }) }),
}));
const mockGetContext = jest.fn(
  async (_params: { organizationId: string; subject: OrganizationPolicySubject }) => mockContext
);
/** Only the grant mode is read from the policy by the catalog filter under test. */
type MockModelPolicy = {
  policyRevision: number;
  memberGrant: { mode: string };
  dataCollection?: 'allow' | 'deny';
};
const mockPolicy: MockModelPolicy = {
  policyRevision: 7,
  memberGrant: { mode: 'selected' },
};
const mockEvaluatePolicy = jest.fn(
  (_context: OrganizationGroupPolicyContext): MockModelPolicy => mockPolicy
);
const ALLOWED_MODEL_ROUTES: ReadonlySet<string> = new Set(['groq']);
const DENIAL_SOURCES: Record<string, string> = {
  'provider/blocked': 'no_grant',
  'provider/ceiling-inference': 'organization_provider',
  'provider/ceiling-catalog': 'organization_provider',
  'provider/ceiling-gateway': 'organization_provider',
  'provider/deny-listed-inference': 'organization_model',
  'provider/ungranted-inference': 'no_grant',
  'provider/ungranted-catalog': 'no_grant',
};
let mockProviderRoutes: Record<string, ReadonlySet<string>>;
const mockDecision = jest.fn(async (policy: unknown, id: string) => {
  if ((policy as MockModelPolicy).memberGrant.mode === 'unrestricted') return { allowed: true };
  return DENIAL_SOURCES[id]
    ? { allowed: false, denialSource: DENIAL_SOURCES[id] }
    : {
        allowed: true,
        ...(mockProviderRoutes[id] && { eligibleProviderRoutes: mockProviderRoutes[id] }),
      };
});
const mockIsNonTrialEnterprise = jest.fn(async (_organizationId: string, _db: unknown) => false);
const INFERENCE_PROVIDER_BYOK_MODELS = new Set([
  'provider/ceiling-inference',
  'provider/deny-listed-inference',
  'provider/ungranted-inference',
]);
const mockInferenceProviderUserByok = jest.fn(
  async (modelId: string, _providers: readonly string[]) =>
    INFERENCE_PROVIDER_BYOK_MODELS.has(modelId)
);
type MockByokKey = { providerId: string; serveCatalogModels: boolean };
const mockByok = jest.fn<Promise<OpenRouterCatalogModel[]>, [readonly MockByokKey[]]>();
const mockCustom = jest.fn<
  Promise<OpenRouterCatalogModel[]>,
  [string, readonly string[], string | null, ReadonlySet<string>?]
>();
const mockEnabledKeys = jest.fn(async (_db: unknown, _owner: unknown): Promise<MockByokKey[]> => [
  { providerId: 'openai', serveCatalogModels: false },
]);
/** Replica snapshot loads a test expects; anything else fails the test teardown. */
let expectedReplicaLoads = 0;
const CHAT_COMPLETIONS_KEYS: DirectByokCatalogServingKey[] = [
  { chatApis: ['chat_completions'], clientApi: 'chat_completions' },
];
function catalogServing(modelIds: string[]): DirectByokCatalogServing {
  return new Map(modelIds.map(modelId => [modelId, CHAT_COMPLETIONS_KEYS]));
}
const mockCatalogServing = catalogServing(['provider/allowed']);
const mockDirectByokCatalogServing = jest.fn(
  async (
    _organizationId: string,
    _policy: unknown,
    _enabledKeys?: readonly MockByokKey[]
  ): Promise<DirectByokCatalogServing> => mockCatalogServing
);
const mockCatalogAvailability = jest.fn(
  (models: OpenRouterCatalogModel[], _serving: DirectByokCatalogServing) => models
);
const mockAvailability = jest.fn(
  async (
    models: OpenRouterCatalogModel[],
    _providers: string[],
    _getAllowedProviders?: (modelId: string) => ReadonlySet<string> | undefined
  ) => models.map(model => ({ ...model, hasUserByokAvailable: model.id === 'provider/allowed' }))
);
const mockTagChatGpt = jest.fn(async (_owner: unknown, models: OpenRouterCatalogModel[]) => models);
const mockTagClaude = jest.fn(async (_owner: unknown, models: OpenRouterCatalogModel[]) => models);
type MockChatGptEligibility =
  | { kind: 'inactive' }
  | {
      kind: 'active';
      servedModelIds: (ids: readonly string[]) => Promise<Set<string>>;
      tagModels: (models: OpenRouterCatalogModel[]) => Promise<OpenRouterCatalogModel[]>;
    };
type MockClaudeEligibility =
  | { kind: 'inactive' }
  | {
      kind: 'active';
      tagModels: (models: OpenRouterCatalogModel[]) => Promise<OpenRouterCatalogModel[]>;
    };
const mockPrepareChatGpt = jest.fn<Promise<MockChatGptEligibility>, [unknown]>(async owner => ({
  kind: 'active',
  servedModelIds: async () => new Set<string>(),
  tagModels: async (models: OpenRouterCatalogModel[]) => mockTagChatGpt(owner, models),
}));
const mockPrepareClaude = jest.fn<Promise<MockClaudeEligibility>, [unknown]>(async owner => ({
  kind: 'active',
  tagModels: async (models: OpenRouterCatalogModel[]) => mockTagClaude(owner, models),
}));
let mockKiloRouteIneligible: string[] = [];
let mockVercelModelIds: ReadonlySet<string> = new Set(['vendor/model']);
const mockVercelLanguageModelIds = jest.fn(async () => mockVercelModelIds);
const mockKiloRouteIneligibleCandidates = jest.fn(
  async (
    _routing: Omit<GatewaySettingsRouting, 'caller' | 'loadStoredByokKeys'>,
    _candidateIds: ReadonlyArray<string>
  ) => mockKiloRouteIneligible
);

jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog', () => ({
  requireCustomLlmsById: async () => new Map(),
  isCustomLlm: async (modelId: string) => modelId === 'vendor/claude-custom',
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    select: jest.fn(() => ({
      from: () => ({ orderBy: mockReadRows, leftJoin: () => ({ orderBy: mockReadRows }) }),
    })),
  },
  readDb: { select: mockReplicaSelect },
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/openrouter', () => ({
  getEnhancedOpenRouterModels: jest.fn(async () => mockCatalog),
  buildAutoModelCatalogEntry: jest.fn(() => catalogModel('kilo-auto/org')),
}));
jest.mock(
  '@kilocode/web-shared/lib/organizations/organization-group-policy-context.server',
  () => ({
    getOrganizationGroupPolicyContext: mockGetContext,
  })
);
jest.mock(
  '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server',
  () => ({
    allowsInferenceProviderUserByok: jest.requireActual<Record<string, unknown>>(
      '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server'
    ).allowsInferenceProviderUserByok,
    evaluateEffectiveModelAccessPolicy: mockEvaluatePolicy,
    getEffectiveModelDecision: mockDecision,
  })
);
jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-llm/listAvailableCustomLlms', () => ({
  listAvailableCustomLlms: mockCustom,
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/direct-byok', () => ({
  getDirectByokModels: mockByok,
}));
jest.mock(
  '@kilocode/web-shared/lib/ai-gateway/byok/organization-inference-provider-user-byok',
  () => ({ getAllowedDirectByokCatalogServing: mockDirectByokCatalogServing })
);
jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-model', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/ai-gateway/auto-model'),
  ORG_AUTO_MODEL: { id: 'kilo-auto/org' },
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-auto-model', () => ({
  isOrganizationAutoEnabled: () => mockAutoEnabled,
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/byok', () => ({
  addDirectByokCatalogAvailability: mockCatalogAvailability,
  addUserByokAvailability: mockAvailability,
  getEnabledByokProviders: mockEnabledKeys,
  hasInferenceProviderUserByokForModel: mockInferenceProviderUserByok,
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/is-free-model', () => ({
  isDeniedByProviderPrivacy: async (modelId: string) => modelId.endsWith(':free'),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing', () => ({
  prepareOpenAiChatGptByokEligibility: mockPrepareChatGpt,
  tagOpenAiChatGptByokModels: mockTagChatGpt,
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/claude-billing/byok-models', () => ({
  prepareClaudeBillingByokEligibility: mockPrepareClaude,
  tagClaudeBillingByokModels: mockTagClaude,
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers-config', () => ({
  getByokOnlyProvidersConfig: async () =>
    jest.requireActual<typeof ByokOnlyProvidersHelper>(
      '@kilocode/web-shared/tests/helpers/byok-only-providers.helper'
    ).TEST_BYOK_ONLY_PROVIDERS_CONFIG,
}));
jest.mock('@kilocode/web-shared/lib/organizations/non-trial-enterprise', () => ({
  isNonTrialEnterpriseOrganization: mockIsNonTrialEnterprise,
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/gateway-settings-candidates', () => ({
  kiloRouteIneligibleCandidates: mockKiloRouteIneligibleCandidates,
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache', () => ({
  getVercelLanguageModelIdsFromDatabase: mockVercelLanguageModelIds,
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store', () => ({
  openAiChatGptSharedServicesOwner: (organizationId: string) => ({
    organizationId,
    scope: 'shared_services',
  }),
}));

const checkedAt = '2026-09-01T00:00:00.000Z';
const benchmark: EnkryptBenchmark = {
  model_name: 'Fixture model',
  provider: 'Fixture provider',
  risk_score: 0,
  bias_score: null,
  ingestedAt: '2026-08-27T00:00:00.000Z',
  evaluatedAt: null,
};
const verification = { checkedAt, scoreHash: fingerprintEnkryptScore(benchmark) };
const subject: OrganizationPolicySubject = { type: 'member', kiloUserId: 'fixture-user' };
const terminalBench = { overallScore: 0.7, avgAttemptCostUsd: 12 };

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
    terminalBench,
    mayTrainOnYourPrompts: false,
    ...overrides,
  };
}

function entry(
  id = 'provider/allowed',
  score = benchmark,
  check: unknown = verification,
  isStealth = false
): CatalogRow {
  return {
    openrouterId: id,
    isActive: true,
    isStealth,
    enkrypt: score,
    terminalBench: undefined,
    verification: check,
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

let producer: typeof Producer;
let cache: typeof Cache;
let enkrypt: typeof Enkrypt;
let mockFetch: jest.SpiedFunction<typeof fetch>;

beforeAll(async () => {
  [producer, cache, enkrypt] = await Promise.all([
    import('./organization-models'),
    import('@kilocode/web-shared/lib/model-stats/model-stats-cache'),
    import('@kilocode/web-shared/lib/model-stats/enkrypt'),
  ]);
});

beforeEach(() => {
  cache.resetModelStatsCacheForTests();
  jest.clearAllMocks();
  mockIsNonTrialEnterprise.mockReset();
  mockIsNonTrialEnterprise.mockImplementation(async () => false);
  jest.useFakeTimers();
  jest.setSystemTime(Date.parse(checkedAt));
  mockFetch = jest
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('Unexpected network request'));
  mockAutoEnabled = false;
  mockKiloRouteIneligible = [];
  mockVercelModelIds = new Set(['vendor/model']);
  mockProviderRoutes = { 'provider/allowed': ALLOWED_MODEL_ROUTES };
  mockContext = {
    organization: organization(),
    defaultPolicies: [{ type: 'model_access', data: { mode: 'none' } }],
    groups: [
      {
        id: 'fixture-group',
        policies: [
          {
            type: 'model_access',
            data: {
              mode: 'selected',
              model_allow_list: ['provider/allowed'],
              provider_allow_list: [],
            },
          },
        ],
      },
    ],
    policyRevision: 7,
  };
  mockCatalog = {
    fixtureCatalogMarker: 'preserved',
    data: [
      catalogModel('provider/allowed'),
      catalogModel('provider/blocked'),
      catalogModel('provider/training', { mayTrainOnYourPrompts: true }),
    ],
  };
  mockReadRows.mockReset().mockResolvedValue([entry(), entry('provider/blocked')]);
  mockReplicaRows.mockReset().mockResolvedValue([entry(), entry('provider/blocked')]);
  mockReplicaSelect.mockClear();
  expectedReplicaLoads = 0;
  mockByok.mockReset().mockResolvedValue([catalogModel('morph-byok/private')]);
  mockCustom
    .mockReset()
    .mockResolvedValue([catalogModel('kilo-internal/private', { mayTrainOnYourPrompts: true })]);
  mockTagChatGpt.mockReset().mockImplementation(async (_owner, models) => models);
  mockTagClaude.mockReset().mockImplementation(async (_owner, models) => models);
});

afterEach(() => {
  expect(mockFetch).not.toHaveBeenCalled();
  expect(mockReplicaSelect).toHaveBeenCalledTimes(expectedReplicaLoads);
  jest.useRealTimers();
  jest.restoreAllMocks();
});

async function primeAnnotatedCatalog() {
  const snapshot = await enkrypt.getEnkryptBenchmarks();
  mockCatalog = { ...mockCatalog, data: enkrypt.publishEnkryptModels(mockCatalog.data, snapshot) };
  for (const model of mockCatalog.data) Object.freeze(model);
  Object.freeze(mockCatalog.data);
  expect(mockCatalog.data[0].enkrypt).toMatchObject({
    lastCheckedAt: checkedAt,
    freshness: 'fresh',
  });
}

function pauseAt(stage: 'byok' | 'custom') {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const models =
    stage === 'byok'
      ? [catalogModel('morph-byok/private')]
      : [catalogModel('kilo-internal/private', { mayTrainOnYourPrompts: true })];
  const lookup = stage === 'byok' ? mockByok : mockCustom;
  lookup.mockImplementationOnce(async () => {
    entered.resolve();
    await release.promise;
    return models;
  });
  return { entered: entered.promise, release: release.resolve };
}

async function resultFor(policySubject = subject, audience: OrganizationModelAudience = 'member') {
  const result = await producer.getAvailableModelsForOrganization(
    'fixture-org',
    policySubject,
    audience,
    { countryCode: null }
  );
  if (!result) throw new Error('Expected organization catalog');
  expect(result).toHaveProperty('fixtureCatalogMarker', 'preserved');
  const serialized = JSON.stringify(result);
  expect(serialized).not.toContain(verification.scoreHash);
  for (const field of ['verification', 'scoreHash', 'observedAt', 'generation', 'entries']) {
    expect(serialized).not.toContain(field);
  }
  return result;
}

describe('organization model producer publication', () => {
  describe.each(['byok', 'custom'] as const)('during %s lookup', stage => {
    describe.each(['expiry', 'invalidation'] as const)('%s', boundary => {
      it.each(['failure', 'hidden', 'verified'] as const)(
        'uses only final snapshot eligibility after %s refresh',
        async refresh => {
          await primeAnnotatedCatalog();
          const previouslyAnnotated = mockCatalog.data[0].enkrypt;
          const pending = pauseAt(stage);
          const response = resultFor();
          await pending.entered;
          expect(mockReadRows).toHaveBeenCalledTimes(1);
          if (boundary === 'expiry') jest.advanceTimersByTime(300_000);
          else cache.invalidateModelStatsCache();
          const updated = { ...benchmark, risk_score: 9 };
          const check = {
            checkedAt: new Date(Date.now()).toISOString(),
            scoreHash: fingerprintEnkryptScore(updated),
          };
          if (refresh === 'failure') mockReadRows.mockRejectedValue(new Error('Unavailable'));
          else
            mockReadRows.mockResolvedValue([
              entry('provider/allowed', updated, check, refresh === 'hidden'),
            ]);
          pending.release();
          const result = await response;
          expect(JSON.stringify(result)).not.toContain(check.scoreHash);
          const model = result.data.find(model => model.id === 'provider/allowed');
          expect(model).toBeDefined();
          expect(model?.terminalBench).toEqual(terminalBench);
          expect(model?.hasUserByokAvailable).toBe(true);
          if (refresh === 'verified')
            expect(model?.enkrypt).toMatchObject({
              risk_score: 9,
              lastCheckedAt: check.checkedAt,
              freshness: 'fresh',
            });
          else expect(model).not.toHaveProperty('enkrypt');
          expect(result.data.map(model => model.id)).toEqual([
            'provider/allowed',
            'provider/training',
            'morph-byok/private',
            'kilo-internal/private',
          ]);
          expect(mockCatalog.data[0].enkrypt).toBe(previouslyAnnotated);
          expect(mockReadRows).toHaveBeenCalledTimes(2);
        }
      );
    });
  });

  it('preserves scoped policy decisions and explicit custom/BYOK access across repeated producer calls', async () => {
    await primeAnnotatedCatalog();
    mockAutoEnabled = true;
    const defaultSubject: OrganizationPolicySubject = { type: 'defaultAccess' };
    const results = await Promise.all([resultFor(), resultFor(defaultSubject), resultFor()]);
    expect(mockGetContext).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'fixture-org', subject })
    );
    expect(mockGetContext).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'fixture-org', subject: defaultSubject })
    );
    expect(mockEvaluatePolicy).toHaveBeenCalledWith(mockContext);
    expect(mockCustom).toHaveBeenCalledWith('fixture-org', ['fixture-group'], null);
    expect(mockByok).toHaveBeenCalledWith([{ providerId: 'openai', serveCatalogModels: false }]);
    expect(mockEnabledKeys).toHaveBeenCalledWith(expect.anything(), {
      type: 'organization',
      id: 'fixture-org',
    });
    expect(mockDirectByokCatalogServing).toHaveBeenCalledWith('fixture-org', mockPolicy, [
      { providerId: 'openai', serveCatalogModels: false },
    ]);
    expect(mockAvailability).toHaveBeenCalledWith(
      [mockCatalog.data[0], mockCatalog.data[2]],
      ['openai'],
      expect.any(Function)
    );
    expect(mockCatalogAvailability).toHaveBeenCalledWith(expect.any(Array), mockCatalogServing);
    const getAllowedProviders = mockAvailability.mock.calls[0][2];
    expect(getAllowedProviders?.('provider/allowed')).toEqual(ALLOWED_MODEL_ROUTES);
    expect(getAllowedProviders?.('provider/training')).toBeUndefined();
    expect(mockDecision.mock.calls.map(([policy, id]) => ({ policy, id }))).toEqual(
      expect.arrayContaining(mockCatalog.data.map(model => ({ policy: mockPolicy, id: model.id })))
    );
    expect(
      mockDecision.mock.calls.every(([, id]) => mockCatalog.data.some(model => model.id === id))
    ).toBe(true);
    for (const result of results) {
      expect(result.data.map(model => model.id)).toEqual([
        'provider/allowed',
        'provider/training',
        'kilo-auto/org',
        'morph-byok/private',
        'kilo-internal/private',
      ]);
      expect(result.data[0].enkrypt?.lastCheckedAt).toBe(checkedAt);
      expect(result.data[2]).not.toHaveProperty('enkrypt');
    }
    expect(mockReadRows).toHaveBeenCalledTimes(1);
  });

  it.each(
    (['teams', 'enterprise'] as const).flatMap(plan =>
      (['allow', 'deny', null, undefined] as const).map(dataCollection => ({
        plan,
        dataCollection,
      }))
    )
  )(
    'hides models that may train only on deny and strips appended raw scores ($plan, $dataCollection)',
    async ({ plan, dataCollection }) => {
      await primeAnnotatedCatalog();
      mockContext.organization.plan = plan;
      mockContext.organization.settings =
        dataCollection === undefined ? {} : { data_collection: dataCollection };
      const raw = mockCatalog.data[0].enkrypt;
      const custom = catalogModel('kilo-internal/private', {
        enkrypt: raw,
        mayTrainOnYourPrompts: true,
      });
      const byok = catalogModel('morph-byok/private', { enkrypt: raw, hasUserByokAvailable: true });
      mockCustom.mockResolvedValue([custom]);
      mockByok.mockResolvedValue([byok]);
      const result = await resultFor();
      expect(result.data.some(model => model.id === 'provider/training')).toBe(
        dataCollection !== 'deny'
      );
      expect(result.data.some(model => model.id === 'provider/blocked')).toBe(false);
      for (const input of [custom, byok]) {
        const expected = { ...input };
        delete expected.enkrypt;
        expect(result.data.find(model => model.id === input.id)).toEqual(expected);
        expect(input.enkrypt).toBe(raw);
      }
      expect(mockReadRows).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['teams', 'enterprise'] as const)(
    'lists a private provider model with a free name when a %s organization denies data collection',
    async plan => {
      mockContext.organization.plan = plan;
      mockContext.organization.settings = { data_collection: 'deny' };
      mockByok.mockResolvedValue([
        catalogModel('private-a1b2c3d4e5/acme/coder-free', { hasUserByokAvailable: true }),
      ]);

      const result = await resultFor();

      expect(result.data.map(model => model.id)).toContain('private-a1b2c3d4e5/acme/coder-free');
      expect(result.data.some(model => model.id === 'provider/training')).toBe(false);
    }
  );

  describe('models that may train on prompts under a denial', () => {
    const isListed = async (id = 'provider/training') =>
      (await resultFor()).data.some(model => model.id === id);
    const defaultAvailability = mockAvailability.getMockImplementation();

    beforeEach(() => {
      mockContext.organization.settings = { data_collection: 'deny' };
      // Any key serves the training models, so only the kind of key decides.
      mockAvailability.mockImplementation(async (models, providers) =>
        models.map(model => ({ ...model, hasUserByokAvailable: providers.length > 0 }))
      );
    });

    afterEach(() => {
      mockAvailability.mockImplementation(defaultAvailability);
    });

    it.each([
      ['a provider key', ['minimax'], true],
      ['a provider key beside a gateway key', ['openrouter', 'minimax'], true],
      ['only an OpenRouter key', ['openrouter'], false],
      ['only a Vercel AI Gateway key', ['vercel-ai-gateway'], false],
      ['no key', [], false],
    ])('with %s', async (_name, providerIds, listed) => {
      mockEnabledKeys.mockResolvedValueOnce(
        providerIds.map(providerId => ({ providerId, serveCatalogModels: false }))
      );

      expect(await isListed()).toBe(listed);
    });

    it('lists a model a catalog-mode direct key serves', async () => {
      mockEnabledKeys.mockResolvedValueOnce([]);
      mockDirectByokCatalogServing.mockResolvedValueOnce(catalogServing(['provider/training']));

      expect(await isListed()).toBe(true);
    });

    it.each([
      ['a gateway key', 'openrouter', false],
      ['a provider key', 'minimax', true],
    ])(
      'lets %s beside a direct key decide the client API: %s',
      async (_name, providerId, marked) => {
        mockEnabledKeys.mockResolvedValueOnce([{ providerId, serveCatalogModels: false }]);
        mockDirectByokCatalogServing.mockResolvedValueOnce(catalogServing(['provider/training']));

        await resultFor();

        const [models] = mockCatalogAvailability.mock.calls[0];
        expect(models.find(model => model.id === 'provider/training')?.hasUserByokAvailable).toBe(
          marked
        );
      }
    );

    it('hides a free model even with a provider key', async () => {
      mockCatalog.data.push(
        catalogModel('provider/training:free', { mayTrainOnYourPrompts: true })
      );
      mockEnabledKeys.mockResolvedValueOnce([{ providerId: 'minimax', serveCatalogModels: false }]);

      expect(await isListed('provider/training:free')).toBe(false);
    });

    it('checks provider keys against the providers the policy allows for the model', async () => {
      const allowed = new Set(['minimax']);
      mockProviderRoutes['provider/training'] = allowed;
      mockEnabledKeys.mockResolvedValueOnce([{ providerId: 'minimax', serveCatalogModels: false }]);

      await resultFor();

      const [models, providers, getAllowedProviders] = mockAvailability.mock.calls[1];
      expect(models.map(model => model.id)).toEqual(['provider/training']);
      expect(providers).toEqual(['minimax']);
      expect(getAllowedProviders?.('provider/training')).toBe(allowed);
    });
  });

  it('reads the snapshot through the read client a gateway caller passes', async () => {
    const { readDb } = jest.requireMock<typeof Drizzle>('@kilocode/web-shared/lib/drizzle');
    expectedReplicaLoads = 1;
    const updated = { ...benchmark, risk_score: 9 };
    mockReplicaRows.mockResolvedValue([
      entry('provider/allowed', updated, {
        checkedAt,
        scoreHash: fingerprintEnkryptScore(updated),
      }),
    ]);

    const result = await producer.getAvailableModelsForOrganization(
      'fixture-org',
      subject,
      'member',
      { fromDb: readDb, countryCode: null }
    );

    expect(mockGetContext).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'fixture-org', fromDb: readDb })
    );
    expect(mockReadRows).not.toHaveBeenCalled();
    expect(result?.data[0].enkrypt).toMatchObject({
      risk_score: 9,
      lastCheckedAt: checkedAt,
      freshness: 'fresh',
    });
  });

  it('starts the direct BYOK catalog serving check while the catalog fetch is pending', async () => {
    const { getEnhancedOpenRouterModels } = jest.requireMock<{
      getEnhancedOpenRouterModels: jest.Mock;
    }>('@kilocode/web-shared/lib/ai-gateway/providers/openrouter');
    const catalog = Promise.withResolvers<typeof mockCatalog>();
    const serving = Promise.withResolvers<DirectByokCatalogServing>();
    getEnhancedOpenRouterModels.mockImplementationOnce(() => catalog.promise);
    mockDirectByokCatalogServing.mockImplementationOnce(() => serving.promise);

    const response = resultFor();
    for (let i = 0; i < 20 && mockDirectByokCatalogServing.mock.calls.length === 0; i++) {
      await Promise.resolve();
    }
    const startedBeforeCatalog = mockDirectByokCatalogServing.mock.calls.length === 1;

    serving.resolve(mockCatalogServing);
    catalog.resolve(mockCatalog);
    await response;

    expect(startedBeforeCatalog).toBe(true);
  });

  it('starts the custom LLM and direct BYOK model loads while the catalog fetch is pending', async () => {
    const { getEnhancedOpenRouterModels } = jest.requireMock<{
      getEnhancedOpenRouterModels: jest.Mock;
    }>('@kilocode/web-shared/lib/ai-gateway/providers/openrouter');
    const catalog = Promise.withResolvers<typeof mockCatalog>();
    getEnhancedOpenRouterModels.mockImplementationOnce(() => catalog.promise);

    const response = resultFor();
    for (
      let i = 0;
      i < 50 && (mockCustom.mock.calls.length === 0 || mockByok.mock.calls.length === 0);
      i++
    ) {
      await Promise.resolve();
    }
    const startedBeforeCatalog =
      mockCustom.mock.calls.length === 1 && mockByok.mock.calls.length === 1;

    catalog.resolve(mockCatalog);
    const result = await response;

    expect(startedBeforeCatalog).toBe(true);
    expect(mockCustom).toHaveBeenCalledWith('fixture-org', ['fixture-group'], null);
    expect(mockByok).toHaveBeenCalledWith([{ providerId: 'openai', serveCatalogModels: false }]);
    expect(result.data.map(model => model.id)).toEqual([
      'provider/allowed',
      'provider/training',
      'morph-byok/private',
      'kilo-internal/private',
    ]);
  });

  it('reuses a preloaded catalog and direct BYOK snapshot without reloading them', async () => {
    const { getEnhancedOpenRouterModels } = jest.requireMock<{
      getEnhancedOpenRouterModels: jest.Mock;
    }>('@kilocode/web-shared/lib/ai-gateway/providers/openrouter');
    const preloadedKeys: EnabledByokProvider[] = [
      { providerId: 'minimax', serveCatalogModels: false },
    ];
    const preloadedModels = [catalogModel('morph-byok/preloaded')] as DirectByokModelListing[];

    const result = await producer.getAvailableModelsForOrganization(
      'fixture-org',
      subject,
      'member',
      {
        countryCode: null,
        includeEnkrypt: false,
        preloadedCatalog: mockCatalog,
        preloadedDirectByok: { enabledKeys: preloadedKeys, models: preloadedModels },
      }
    );

    expect(getEnhancedOpenRouterModels).not.toHaveBeenCalled();
    expect(mockEnabledKeys).not.toHaveBeenCalled();
    expect(mockByok).not.toHaveBeenCalled();
    expect(mockDirectByokCatalogServing).toHaveBeenCalledWith(
      'fixture-org',
      mockPolicy,
      preloadedKeys
    );
    expect(mockCatalogAvailability).toHaveBeenCalledWith(expect.any(Array), mockCatalogServing);
    expect(result?.data.map(model => model.id)).toEqual([
      'provider/allowed',
      'provider/training',
      'morph-byok/preloaded',
      'kilo-internal/private',
    ]);
  });

  it('loads only the catalog or direct BYOK inputs a caller does not preload', async () => {
    const { getEnhancedOpenRouterModels } = jest.requireMock<{
      getEnhancedOpenRouterModels: jest.Mock;
    }>('@kilocode/web-shared/lib/ai-gateway/providers/openrouter');
    const preloadedKeys: EnabledByokProvider[] = [
      { providerId: 'minimax', serveCatalogModels: false },
    ];

    await producer.getAvailableModelsForOrganization('fixture-org', subject, 'member', {
      countryCode: null,
      includeEnkrypt: false,
      preloadedDirectByok: { enabledKeys: preloadedKeys, models: [] },
    });

    expect(getEnhancedOpenRouterModels).toHaveBeenCalledTimes(1);
    expect(mockEnabledKeys).not.toHaveBeenCalled();
    expect(mockByok).not.toHaveBeenCalled();

    getEnhancedOpenRouterModels.mockClear();
    await producer.getAvailableModelsForOrganization('fixture-org', subject, 'member', {
      countryCode: null,
      includeEnkrypt: false,
      preloadedCatalog: mockCatalog,
    });

    expect(getEnhancedOpenRouterModels).not.toHaveBeenCalled();
    expect(mockEnabledKeys).toHaveBeenCalledTimes(1);
    expect(mockByok).toHaveBeenCalledTimes(1);
  });

  it('starts both connection eligibility reads while the catalog fetch is pending', async () => {
    const { getEnhancedOpenRouterModels } = jest.requireMock<{
      getEnhancedOpenRouterModels: jest.Mock;
    }>('@kilocode/web-shared/lib/ai-gateway/providers/openrouter');
    const catalog = Promise.withResolvers<typeof mockCatalog>();
    getEnhancedOpenRouterModels.mockImplementationOnce(() => catalog.promise);

    let response: Promise<OpenRouterModelsResponse> | undefined;
    let startedBeforeCatalog = false;
    try {
      response = resultFor();
      for (
        let i = 0;
        i < 50 &&
        (mockPrepareChatGpt.mock.calls.length === 0 || mockPrepareClaude.mock.calls.length === 0);
        i++
      ) {
        await Promise.resolve();
      }
      startedBeforeCatalog =
        mockPrepareChatGpt.mock.calls.length === 1 && mockPrepareClaude.mock.calls.length === 1;
    } finally {
      catalog.resolve(mockCatalog);
    }
    if (response === undefined) throw new Error('Expected the catalog request to have started');
    const result = await response;

    expect(startedBeforeCatalog).toBe(true);
    expect(mockPrepareChatGpt).toHaveBeenCalledWith({
      kiloUserId: 'fixture-user',
      organizationId: 'fixture-org',
    });
    expect(mockPrepareClaude).toHaveBeenCalledWith({
      kind: 'organization',
      organizationId: 'fixture-org',
    });
    expect(mockGetContext.mock.invocationCallOrder[0]).toBeLessThan(
      mockPrepareChatGpt.mock.invocationCallOrder[0]
    );
    expect(mockGetContext.mock.invocationCallOrder[0]).toBeLessThan(
      mockPrepareClaude.mock.invocationCallOrder[0]
    );
    expect(result.data.map(model => model.id)).toEqual([
      'provider/allowed',
      'provider/training',
      'morph-byok/private',
      'kilo-internal/private',
    ]);
  });

  it('starts no connection eligibility read when the policy context denies the subject', async () => {
    const denied = new Error('Not an organization member');
    mockGetContext.mockRejectedValueOnce(denied);

    await expect(
      producer.getAvailableModelsForOrganization('fixture-org', subject, 'member', {
        countryCode: null,
      })
    ).rejects.toBe(denied);

    expect(mockPrepareChatGpt).not.toHaveBeenCalled();
    expect(mockPrepareClaude).not.toHaveBeenCalled();
    expect(mockIsNonTrialEnterprise).not.toHaveBeenCalled();
    expect(mockTagChatGpt).not.toHaveBeenCalled();
    expect(mockTagClaude).not.toHaveBeenCalled();
  });

  it('starts the enterprise subscription lookup while the catalog fetch is pending', async () => {
    const { getEnhancedOpenRouterModels } = jest.requireMock<{
      getEnhancedOpenRouterModels: jest.Mock;
    }>('@kilocode/web-shared/lib/ai-gateway/providers/openrouter');
    const catalog = Promise.withResolvers<typeof mockCatalog>();
    const enterprise = Promise.withResolvers<boolean>();
    getEnhancedOpenRouterModels.mockImplementationOnce(() => catalog.promise);
    mockIsNonTrialEnterprise.mockImplementationOnce(() => enterprise.promise);

    let response: Promise<OpenRouterModelsResponse> | undefined;
    let startedBeforeCatalog = false;
    try {
      response = resultFor();
      for (
        let i = 0;
        i < 50 &&
        (mockIsNonTrialEnterprise.mock.calls.length === 0 ||
          getEnhancedOpenRouterModels.mock.calls.length === 0);
        i++
      ) {
        await Promise.resolve();
      }
      startedBeforeCatalog = mockIsNonTrialEnterprise.mock.calls.length === 1;
    } finally {
      catalog.resolve(mockCatalog);
      enterprise.resolve(false);
    }
    if (response === undefined) throw new Error('Expected the catalog request to have started');
    const result = await response;

    expect(startedBeforeCatalog).toBe(true);
    expect(mockIsNonTrialEnterprise).toHaveBeenCalledWith('fixture-org', expect.anything());
    expect(result.data.map(model => model.id)).toEqual([
      'provider/allowed',
      'provider/training',
      'morph-byok/private',
      'kilo-internal/private',
    ]);
  });

  it('serves the catalog when the enterprise lookup rejects and no filter needs it', async () => {
    mockIsNonTrialEnterprise.mockRejectedValueOnce(new Error('entitlement lookup failed'));

    const result = await resultFor();

    expect(mockIsNonTrialEnterprise).toHaveBeenCalledTimes(1);
    expect(result.data.map(model => model.id)).toEqual([
      'provider/allowed',
      'provider/training',
      'morph-byok/private',
      'kilo-internal/private',
    ]);
  });

  it('does not prepare ChatGPT eligibility without an owner but still prepares Claude', async () => {
    await resultFor({ type: 'defaultAccess' });

    expect(mockPrepareChatGpt).not.toHaveBeenCalled();
    expect(mockPrepareClaude).toHaveBeenCalledWith({
      kind: 'organization',
      organizationId: 'fixture-org',
    });
  });

  it('returns the same serialized catalog when both connections are inactive', async () => {
    mockPrepareChatGpt.mockResolvedValueOnce({ kind: 'inactive' });
    mockPrepareClaude.mockResolvedValueOnce({ kind: 'inactive' });

    const inactive = await resultFor();

    expect(mockTagChatGpt).not.toHaveBeenCalled();
    expect(mockTagClaude).not.toHaveBeenCalled();
    const activeNoop = await resultFor();
    expect(JSON.stringify(inactive)).toBe(JSON.stringify(activeNoop));
  });

  it.each(['chatgpt', 'claude'] as const)(
    'propagates a %s eligibility lookup failure instead of returning a catalog',
    async which => {
      const failure = new Error(`${which} eligibility lookup failed`);
      if (which === 'chatgpt') mockPrepareChatGpt.mockRejectedValueOnce(failure);
      else mockPrepareClaude.mockRejectedValueOnce(failure);

      await expect(
        producer.getAvailableModelsForOrganization('fixture-org', subject, 'member', {
          countryCode: null,
        })
      ).rejects.toBe(failure);
    }
  );

  it('builds the public and private custom LLM lists for the requester country', async () => {
    await producer.getAvailableModelsForOrganization('fixture-org', subject, 'member', {
      countryCode: 'CU',
    });

    const { getEnhancedOpenRouterModels } = jest.requireMock<{
      getEnhancedOpenRouterModels: jest.Mock;
    }>('@kilocode/web-shared/lib/ai-gateway/providers/openrouter');
    const { db } = jest.requireMock<typeof Drizzle>('@kilocode/web-shared/lib/drizzle');
    expect(getEnhancedOpenRouterModels).toHaveBeenCalledWith({
      countryCode: 'CU',
      fromDb: db,
      includeEnkrypt: false,
    });
    expect(mockCustom).toHaveBeenCalledWith('fixture-org', ['fixture-group'], 'CU');
  });

  it('skips Enkrypt publication when the caller handles the final serialization boundary', async () => {
    await producer.getAvailableModelsForOrganization('fixture-org', subject, 'member', {
      countryCode: null,
      includeEnkrypt: false,
    });

    expect(mockReadRows).not.toHaveBeenCalled();
    expect(mockReplicaRows).not.toHaveBeenCalled();
  });

  it('does not freshen new score content with an old mismatched verification', async () => {
    await primeAnnotatedCatalog();
    cache.invalidateModelStatsCache();
    mockReadRows.mockResolvedValue([
      entry('provider/allowed', { ...benchmark, risk_score: 9 }, verification),
    ]);
    const result = await resultFor();
    expect(result.data[0].enkrypt).toMatchObject({
      risk_score: 9,
      lastCheckedAt: benchmark.ingestedAt,
      freshness: 'stale',
    });
    expect(mockReadRows).toHaveBeenCalledTimes(2);
  });

  it('tags the member ChatGPT connection and skips the default-access subject', async () => {
    mockTagChatGpt.mockImplementation(async (_owner, models: OpenRouterCatalogModel[]) =>
      models.map(model =>
        model.id === 'provider/training' ? { ...model, hasUserByokAvailable: true } : model
      )
    );

    const memberResult = await resultFor();
    expect(mockTagChatGpt).toHaveBeenCalledWith(
      { kiloUserId: 'fixture-user', organizationId: 'fixture-org' },
      expect.any(Array)
    );
    expect(
      memberResult.data.find(model => model.id === 'provider/training')?.hasUserByokAvailable
    ).toBe(true);

    mockTagChatGpt.mockClear();
    const defaultResult = await resultFor({ type: 'defaultAccess' });
    expect(mockTagChatGpt).not.toHaveBeenCalled();
    expect(
      defaultResult.data.find(model => model.id === 'provider/training')?.hasUserByokAvailable
    ).toBe(false);
  });

  it('marks a shared-services list only from the shared-services ChatGPT connection', async () => {
    const connected = { member: true, sharedServices: false };
    mockTagChatGpt.mockImplementation(async (owner, models: OpenRouterCatalogModel[]) => {
      const isShared =
        typeof owner === 'object' &&
        owner !== null &&
        'scope' in owner &&
        owner.scope === 'shared_services';
      if (!(isShared ? connected.sharedServices : connected.member)) return models;
      return models.map(model =>
        model.id === 'provider/training' ? { ...model, hasUserByokAvailable: true } : model
      );
    });
    async function byokFor(audience: OrganizationModelAudience) {
      const result = await resultFor(subject, audience);
      return result.data.find(model => model.id === 'provider/training')?.hasUserByokAvailable;
    }

    // Only the viewing member has a connection: a service run cannot use it.
    await expect(byokFor('member')).resolves.toBe(true);
    await expect(byokFor('shared_services')).resolves.toBe(false);
    expect(mockTagChatGpt).toHaveBeenLastCalledWith(
      { organizationId: 'fixture-org', scope: 'shared_services' },
      expect.any(Array)
    );

    connected.sharedServices = true;
    await expect(byokFor('shared_services')).resolves.toBe(true);

    // The organization BYOK key path marks a shared-services list as before.
    const result = await resultFor({ type: 'defaultAccess' }, 'shared_services');
    expect(result.data.find(model => model.id === 'provider/allowed')?.hasUserByokAvailable).toBe(
      true
    );
  });

  it('tags every list from the organization Claude billing link', async () => {
    const owner = { kind: 'organization', organizationId: 'fixture-org' };

    await resultFor(subject, 'member');
    expect(mockTagClaude).toHaveBeenLastCalledWith(owner, expect.any(Array));

    await resultFor(subject, 'shared_services');
    expect(mockTagClaude).toHaveBeenLastCalledWith(owner, expect.any(Array));

    await resultFor({ type: 'defaultAccess' });
    expect(mockTagClaude).toHaveBeenLastCalledWith(owner, expect.any(Array));
  });

  it('runs both connection tagging passes concurrently and merges their badges', async () => {
    const chatGpt = Promise.withResolvers<OpenRouterCatalogModel[]>();
    const claude = Promise.withResolvers<OpenRouterCatalogModel[]>();
    const bases: OpenRouterCatalogModel[][] = [];
    mockTagChatGpt.mockImplementation(async (_owner, models: OpenRouterCatalogModel[]) => {
      bases.push(models);
      return chatGpt.promise;
    });
    mockTagClaude.mockImplementation(async (_owner, models: OpenRouterCatalogModel[]) => {
      bases.push(models);
      return claude.promise;
    });

    const pending = resultFor();
    for (
      let i = 0;
      i < 50 && (mockTagChatGpt.mock.calls.length === 0 || mockTagClaude.mock.calls.length === 0);
      i++
    ) {
      await Promise.resolve();
    }
    expect(mockTagChatGpt).toHaveBeenCalledTimes(1);
    expect(mockTagClaude).toHaveBeenCalledTimes(1);
    expect(bases[1]).toBe(bases[0]);
    const base = bases[0];
    if (base === undefined) throw new Error('Expected the composed base catalog');
    const tagIds = (ids: string[]) =>
      base.map(model =>
        ids.includes(model.id) ? { ...model, hasUserByokAvailable: true, isFree: false } : model
      );
    chatGpt.resolve(tagIds(['provider/training']));
    claude.resolve(tagIds(['morph-byok/private']));

    const result = await pending;

    for (const id of ['provider/training', 'morph-byok/private']) {
      expect(result.data.find(model => model.id === id)).toMatchObject({
        hasUserByokAvailable: true,
        isFree: false,
      });
    }
    const untagged = result.data.find(model => model.id === 'kilo-internal/private');
    expect(untagged).toBeDefined();
    expect(untagged?.hasUserByokAvailable).not.toBe(true);
    expect(untagged?.isFree).toBeUndefined();
  });

  it('preserves a ChatGPT badge when the Claude tagger clones every model', async () => {
    mockTagChatGpt.mockImplementation(async (_owner, models: OpenRouterCatalogModel[]) =>
      models.map(model =>
        model.id === 'provider/training'
          ? { ...model, hasUserByokAvailable: true, isFree: false }
          : model
      )
    );
    mockTagClaude.mockImplementation(async (_owner, models: OpenRouterCatalogModel[]) =>
      models.map(model =>
        model.id === 'morph-byok/private'
          ? { ...model, hasUserByokAvailable: true, isFree: false }
          : { ...model }
      )
    );

    const result = await resultFor();

    for (const id of ['provider/training', 'morph-byok/private']) {
      expect(result.data.find(model => model.id === id)).toMatchObject({
        hasUserByokAvailable: true,
        isFree: false,
      });
    }
  });

  it('scopes provider metadata to eligible routes and separately admitted catalog keys', async () => {
    const publicKey = { ...CHAT_COMPLETIONS_KEYS[0], providerSlug: 'synthetic' };
    mockDirectByokCatalogServing.mockResolvedValueOnce(
      new Map([
        ['provider/allowed', [publicKey]],
        ['provider/ceiling-catalog', [publicKey]],
        ['provider/ungranted-catalog', CHAT_COMPLETIONS_KEYS],
      ])
    );
    mockCatalog.data = [
      'provider/allowed',
      'provider/ceiling-catalog',
      'provider/ungranted-catalog',
      'provider/ceiling-inference',
      'provider/training',
    ].map(id => catalogModel(id, { inference_provider_ids: ['groq', 'other'] }));

    const result = await producer.getAvailableModelsForOrganization(
      'fixture-org',
      subject,
      'member',
      {
        countryCode: null,
        scopeProvidersToMember: true,
      }
    );

    expect(
      Object.fromEntries(result.data.map(model => [model.id, model.inference_provider_ids]))
    ).toMatchObject({
      'provider/allowed': ['groq', 'synthetic'],
      'provider/ceiling-catalog': ['synthetic'],
      'provider/ungranted-catalog': [],
      'provider/ceiling-inference': [],
      'provider/training': ['groq', 'other'],
    });
  });

  it('lists denied models only when an inference provider key the policy admits serves them', async () => {
    const serving = catalogServing([
      'provider/allowed',
      'provider/ceiling-catalog',
      'provider/ungranted-catalog',
    ]);
    mockDirectByokCatalogServing.mockResolvedValueOnce(serving);
    mockEnabledKeys.mockResolvedValueOnce([
      { providerId: 'moonshotai', serveCatalogModels: false },
      { providerId: 'openrouter', serveCatalogModels: false },
    ]);
    mockCatalog = {
      ...mockCatalog,
      data: [
        catalogModel('provider/allowed'),
        catalogModel('provider/ceiling-inference'),
        catalogModel('provider/ceiling-catalog'),
        catalogModel('provider/ceiling-gateway'),
        catalogModel('provider/deny-listed-inference'),
        catalogModel('provider/ungranted-inference'),
        catalogModel('provider/ungranted-catalog'),
      ],
    };

    const result = await resultFor();

    expect(result.data.map(model => model.id)).toEqual([
      'provider/allowed',
      'provider/ceiling-inference',
      'provider/ceiling-catalog',
      'provider/ungranted-catalog',
      'morph-byok/private',
      'kilo-internal/private',
    ]);
    expect(mockDirectByokCatalogServing).toHaveBeenCalledWith('fixture-org', mockPolicy, [
      { providerId: 'moonshotai', serveCatalogModels: false },
      { providerId: 'openrouter', serveCatalogModels: false },
    ]);
    expect(mockCatalogAvailability).toHaveBeenCalledWith(expect.any(Array), serving);
    expect(mockInferenceProviderUserByok).toHaveBeenCalledWith('provider/ceiling-gateway', [
      'moonshotai',
      'openrouter',
    ]);
    expect(mockInferenceProviderUserByok).not.toHaveBeenCalledWith(
      'provider/deny-listed-inference',
      expect.anything()
    );
    expect(mockInferenceProviderUserByok).not.toHaveBeenCalledWith(
      'provider/ceiling-catalog',
      expect.anything()
    );
    const getAllowedProviders = mockAvailability.mock.calls[0][2];
    expect(getAllowedProviders?.('provider/ceiling-inference')).toBeUndefined();
  });

  it("lists the models of the organization's direct BYOK keys and private providers from its keys", async () => {
    const keys = [
      { providerId: 'morph-byok', serveCatalogModels: false },
      { providerId: 'private-aaaaaaaaaa', serveCatalogModels: false },
    ];
    mockEnabledKeys.mockResolvedValueOnce(keys);
    mockByok.mockResolvedValueOnce([
      catalogModel('morph-byok/private'),
      catalogModel('private-aaaaaaaaaa/my-model'),
    ]);

    const result = await resultFor();

    expect(result.data.map(model => model.id)).toEqual([
      'provider/allowed',
      'provider/training',
      'morph-byok/private',
      'private-aaaaaaaaaa/my-model',
      'kilo-internal/private',
    ]);
    expect(mockByok).toHaveBeenCalledWith(keys);
  });

  it('logs one aggregated record for a catalog wider than the allowed models', async () => {
    mockCatalog = {
      ...mockCatalog,
      data: [
        catalogModel('provider/allowed'),
        catalogModel('provider/ceiling-inference'),
        catalogModel('provider/ceiling-gateway'),
        catalogModel('provider/ungranted-inference'),
      ],
    };
    const debug = jest.spyOn(console, 'debug').mockImplementation(() => {});

    const result = await resultFor();

    expect(result.data.map(model => model.id)).toEqual([
      'provider/allowed',
      'provider/ceiling-inference',
      'morph-byok/private',
      'kilo-internal/private',
    ]);
    expect(mockInferenceProviderUserByok).toHaveBeenCalledTimes(2);
    expect(debug).toHaveBeenCalledTimes(1);
    expect(debug.mock.calls[0]?.[0]).toContain('1 of 2 models');
  });

  describe('with models only BYOK-only providers serve', () => {
    let byokAvailableModelIds: ReadonlySet<string>;

    beforeEach(() => {
      byokAvailableModelIds = new Set();
      mockProviderRoutes = {
        'openai/gpt-5.5': new Set(['amazon-bedrock']),
        'openai/gpt-5.4': new Set(['amazon-bedrock', 'virtual']),
        'openai/gpt-5.3': new Set(['amazon-bedrock', 'azure']),
        'anthropic/claude-opus-5': new Set(['anthropic']),
        'vendor/claude-custom': new Set(['anthropic']),
      };
      mockCatalog = {
        ...mockCatalog,
        data: Object.keys(mockProviderRoutes).map(id => catalogModel(id)),
      };
      mockAvailability.mockImplementationOnce(async models =>
        models.map(model => ({
          ...model,
          hasUserByokAvailable: byokAvailableModelIds.has(model.id),
        }))
      );
    });

    it('leaves out a model whose allowed providers Kilo never routes it to, but not a custom LLM', async () => {
      const result = await resultFor();

      expect(result.data.map(model => model.id)).toEqual([
        'openai/gpt-5.3',
        'vendor/claude-custom',
        'morph-byok/private',
        'kilo-internal/private',
      ]);
      expect(mockIsNonTrialEnterprise).toHaveBeenCalledTimes(1);
      expect(mockIsNonTrialEnterprise).toHaveBeenCalledWith('fixture-org', expect.anything());
    });

    it('propagates the enterprise lookup failure when a BYOK-only filter needs it', async () => {
      const failure = new Error('entitlement lookup failed');
      mockIsNonTrialEnterprise.mockRejectedValueOnce(failure);

      await expect(resultFor()).rejects.toBe(failure);
    });

    it("keeps such a model when one of the organization's keys serves it", async () => {
      byokAvailableModelIds = new Set(['openai/gpt-5.5']);

      const result = await resultFor();

      expect(result.data.map(model => model.id)).toContain('openai/gpt-5.5');
      expect(result.data.map(model => model.id)).not.toContain('openai/gpt-5.4');
    });

    it('keeps such a model when a connection serves it', async () => {
      mockTagClaude.mockImplementationOnce(async (_owner, models) =>
        models.map(model =>
          model.id === 'anthropic/claude-opus-5' ? { ...model, hasUserByokAvailable: true } : model
        )
      );

      const ids = (await resultFor()).data.map(model => model.id);

      expect(ids).toContain('anthropic/claude-opus-5');
    });

    it('keeps Claude allowed only through Anthropic for a non-trial enterprise', async () => {
      mockIsNonTrialEnterprise.mockResolvedValueOnce(true);

      const result = await resultFor();

      expect(result.data.map(model => model.id)).toEqual([
        'openai/gpt-5.3',
        'anthropic/claude-opus-5',
        'vendor/claude-custom',
        'morph-byok/private',
        'kilo-internal/private',
      ]);
    });

    it('does not look up the subscription of an organization that is not on the enterprise plan', async () => {
      mockContext = { ...mockContext, organization: { ...organization(), plan: 'teams' } };

      const result = await resultFor();

      expect(result.data.map(model => model.id)).not.toContain('anthropic/claude-opus-5');
      expect(mockIsNonTrialEnterprise).not.toHaveBeenCalled();
    });

    it.each(['unrestricted', 'selected'])(
      'uses catalog providers for a %s grant without a provider restriction',
      async mode => {
        mockEvaluatePolicy.mockReturnValueOnce({ ...mockPolicy, memberGrant: { mode } });
        mockProviderRoutes = {};
        mockCatalog.data = [
          catalogModel('openai/gpt-5.5', { inference_provider_ids: ['amazon-bedrock'] }),
          catalogModel('openai/gpt-5.4', { inference_provider_ids: ['amazon-bedrock', 'virtual'] }),
          catalogModel('openai/gpt-5.3', { inference_provider_ids: ['amazon-bedrock', 'azure'] }),
          catalogModel('openai/gpt-5.2', { inference_provider_ids: [] }),
          catalogModel('anthropic/claude-opus-5', { inference_provider_ids: ['anthropic'] }),
          catalogModel('vendor/claude-custom', { inference_provider_ids: ['anthropic'] }),
        ];
        byokAvailableModelIds = new Set(['openai/gpt-5.5']);
        mockIsNonTrialEnterprise.mockResolvedValueOnce(true);

        const result = await resultFor();

        expect(result.data.map(model => model.id)).toEqual([
          'openai/gpt-5.5',
          'openai/gpt-5.3',
          'openai/gpt-5.2',
          'anthropic/claude-opus-5',
          'vendor/claude-custom',
          'morph-byok/private',
          'kilo-internal/private',
        ]);
        expect(mockIsNonTrialEnterprise).toHaveBeenCalledTimes(1);
        if (mode === 'unrestricted') expect(mockDecision).not.toHaveBeenCalled();
      }
    );

    it('uses the narrower policy routes even when the catalog lists a Kilo-paid alternative', async () => {
      mockCatalog.data = [
        catalogModel('openai/gpt-5.5', { inference_provider_ids: ['amazon-bedrock', 'azure'] }),
      ];

      const result = await resultFor();

      expect(result.data.map(model => model.id)).not.toContain('openai/gpt-5.5');
    });
  });

  it('lists the whole catalog without per-model access lookups for an unrestricted grant', async () => {
    await primeAnnotatedCatalog();
    mockEvaluatePolicy.mockReturnValueOnce({
      policyRevision: 8,
      memberGrant: { mode: 'unrestricted' },
    });
    mockDecision.mockClear();
    mockInferenceProviderUserByok.mockClear();

    const result = await resultFor();

    // Every catalog model is admitted, including the ones the restricted
    // fixture denies, and no provider route is recorded in this mode.
    expect(result.data.map(model => model.id)).toEqual([
      'provider/allowed',
      'provider/blocked',
      'provider/training',
      'morph-byok/private',
      'kilo-internal/private',
    ]);
    expect(mockDecision).not.toHaveBeenCalled();
    expect(mockInferenceProviderUserByok).not.toHaveBeenCalled();
    expect(mockAvailability.mock.calls[0][2]?.('provider/allowed')).toBeUndefined();
  });

  describe('with an inference region', () => {
    beforeEach(() => {
      mockContext.organization.settings = { data_region: 'eu' };
      mockCatalog = {
        ...mockCatalog,
        data: [
          catalogModel('provider/allowed'),
          catalogModel('provider/training'),
          catalogModel('provider/us-only'),
        ],
      };
    });

    it('leaves out the models the region refuses, but not those a key or connection serves', async () => {
      mockKiloRouteIneligible = ['provider/training', 'provider/us-only'];

      const result = await resultFor();

      expect(result.data.map(model => model.id)).toEqual([
        'provider/allowed',
        'morph-byok/private',
        'kilo-internal/private',
      ]);
      expect(mockKiloRouteIneligibleCandidates).toHaveBeenCalledTimes(1);
      const [routing, candidateIds] = mockKiloRouteIneligibleCandidates.mock.calls[0];
      expect(routing).toMatchObject({
        region: 'eu',
        apiKind: null,
        policy: mockPolicy,
        settings: { data_region: 'eu' },
        requestProvider: undefined,
        effectivePrivacy: {},
      });
      expect(candidateIds).not.toContain('provider/allowed');
      expect(candidateIds).toEqual(
        expect.arrayContaining(['provider/training', 'provider/us-only'])
      );
    });

    it('passes the organization data collection policy as the effective privacy', async () => {
      mockEvaluatePolicy.mockReturnValueOnce({ ...mockPolicy, dataCollection: 'deny' });

      await resultFor();

      expect(mockKiloRouteIneligibleCandidates.mock.calls[0][0].effectivePrivacy).toEqual({
        data_collection: 'deny',
      });
    });

    it('starts the enterprise lookup with the catalog reads and reuses it', async () => {
      await resultFor();
      expect(mockIsNonTrialEnterprise).toHaveBeenCalledTimes(1);

      const { isNonTrialEnterprise } = mockKiloRouteIneligibleCandidates.mock.calls[0][0];
      await expect(isNonTrialEnterprise()).resolves.toBe(false);
      await expect(isNonTrialEnterprise()).resolves.toBe(false);
      expect(mockIsNonTrialEnterprise).toHaveBeenCalledTimes(1);
      expect(mockIsNonTrialEnterprise).toHaveBeenCalledWith('fixture-org', expect.anything());
    });

    it.each([
      ['has OpenRouter on and no data region', {}, 'enterprise'],
      ['is not on the enterprise plan', { data_region: 'eu' }, 'teams'],
    ] as const)('lists every model when the organization %s', async (_name, settings, plan) => {
      mockContext.organization.settings = settings;
      mockContext.organization.plan = plan;
      mockKiloRouteIneligible = ['provider/us-only'];

      const result = await resultFor();

      expect(mockKiloRouteIneligibleCandidates).not.toHaveBeenCalled();
      expect(mockVercelLanguageModelIds).not.toHaveBeenCalled();
      expect(result.data.map(model => model.id)).toEqual([
        'provider/allowed',
        'provider/training',
        'provider/us-only',
        'morph-byok/private',
        'kilo-internal/private',
      ]);
    });

    it('leaves out the models no Kilo route serves when only OpenRouter is off', async () => {
      mockContext.organization.settings = { disable_openrouter: true };
      mockKiloRouteIneligible = ['provider/us-only'];

      const result = await resultFor();

      expect(mockKiloRouteIneligibleCandidates).toHaveBeenCalledTimes(1);
      expect(mockKiloRouteIneligibleCandidates.mock.calls[0][0]).toMatchObject({
        region: null,
        settings: { disable_openrouter: true },
      });
      expect(result.data.map(model => model.id)).not.toContain('provider/us-only');
      expect(result.data.map(model => model.id)).toContain('provider/training');
    });

    it.each([{ data_region: 'eu' }, { disable_openrouter: true }] as const)(
      'lists every model while the Vercel catalog is unavailable (%o)',
      async settings => {
        mockContext.organization.settings = settings;
        mockVercelModelIds = new Set();
        mockKiloRouteIneligible = ['provider/us-only'];

        const result = await resultFor();

        expect(mockKiloRouteIneligibleCandidates).not.toHaveBeenCalled();
        expect(result.data.map(model => model.id)).toContain('provider/us-only');
      }
    );
  });
});

describe('candidate-scoped organization models', () => {
  async function candidateResultIds(candidateIds: string[]) {
    const result = await producer.getAvailableModelsForOrganization(
      'fixture-org',
      subject,
      'member',
      { countryCode: null, includeEnkrypt: false, candidateModelIds: new Set(candidateIds) }
    );
    return result.data.map(model => model.id);
  }

  it('skips BYOK, connection, and enterprise lookups on an unrestricted fast path', async () => {
    mockEvaluatePolicy.mockReturnValueOnce({
      policyRevision: 8,
      memberGrant: { mode: 'unrestricted' },
    });
    mockCatalog = {
      fixtureCatalogMarker: 'preserved',
      data: [catalogModel('provider/allowed'), catalogModel('provider/not-candidate')],
    };
    const candidateIds = new Set(['provider/allowed']);

    const result = await producer.getAvailableModelsForOrganization(
      'fixture-org',
      subject,
      'member',
      { countryCode: null, includeEnkrypt: false, candidateModelIds: candidateIds }
    );

    expect(result.data.map(model => model.id)).toEqual(['provider/allowed']);
    expect(mockCustom).toHaveBeenCalledWith('fixture-org', ['fixture-group'], null, candidateIds);
    expect(mockEnabledKeys).not.toHaveBeenCalled();
    expect(mockDirectByokCatalogServing).not.toHaveBeenCalled();
    expect(mockByok).not.toHaveBeenCalled();
    expect(mockPrepareChatGpt).not.toHaveBeenCalled();
    expect(mockPrepareClaude).not.toHaveBeenCalled();
    expect(mockIsNonTrialEnterprise).not.toHaveBeenCalled();
    expect(mockAvailability).not.toHaveBeenCalled();
  });

  it('runs BYOK and direct BYOK policy rescue only when a candidate fails policy', async () => {
    mockCatalog = {
      fixtureCatalogMarker: 'preserved',
      data: [catalogModel('provider/allowed'), catalogModel('provider/blocked')],
    };
    await expect(candidateResultIds(['provider/allowed'])).resolves.toEqual(['provider/allowed']);
    expect(mockEnabledKeys).not.toHaveBeenCalled();
    expect(mockDirectByokCatalogServing).not.toHaveBeenCalled();

    mockDirectByokCatalogServing.mockResolvedValueOnce(catalogServing(['provider/blocked']));
    await expect(candidateResultIds(['provider/allowed', 'provider/blocked'])).resolves.toEqual([
      'provider/allowed',
      'provider/blocked',
    ]);
    expect(mockEnabledKeys).toHaveBeenCalledTimes(1);
    expect(mockDirectByokCatalogServing).toHaveBeenCalledTimes(1);
    expect(mockAvailability).not.toHaveBeenCalled();
    expect(mockPrepareChatGpt).not.toHaveBeenCalled();
    expect(mockPrepareClaude).not.toHaveBeenCalled();
    expect(mockByok).not.toHaveBeenCalled();
  });

  it('admits an inference provider BYOK model only when policy allows that rescue', async () => {
    mockCatalog = {
      fixtureCatalogMarker: 'preserved',
      data: [
        catalogModel('provider/ceiling-inference'),
        catalogModel('provider/deny-listed-inference'),
        catalogModel('provider/allowed'),
      ],
    };
    mockEnabledKeys.mockResolvedValueOnce([
      { providerId: 'moonshotai', serveCatalogModels: false },
    ]);

    const ids = await candidateResultIds([
      'provider/ceiling-inference',
      'provider/deny-listed-inference',
      'provider/allowed',
    ]);

    expect(ids).toEqual(['provider/ceiling-inference', 'provider/allowed']);
    expect(mockEnabledKeys).toHaveBeenCalledTimes(1);
    expect(mockInferenceProviderUserByok).toHaveBeenCalledWith('provider/ceiling-inference', [
      'moonshotai',
    ]);
    expect(mockInferenceProviderUserByok).not.toHaveBeenCalledWith(
      'provider/deny-listed-inference',
      expect.anything()
    );
  });

  it('runs data-collection BYOK rescue only for a training candidate under deny', async () => {
    mockContext.organization.settings = { data_collection: 'deny' };
    mockCatalog = {
      fixtureCatalogMarker: 'preserved',
      data: [
        catalogModel('provider/allowed'),
        catalogModel('provider/training', { mayTrainOnYourPrompts: true }),
      ],
    };
    mockCustom.mockResolvedValueOnce([
      catalogModel('kilo-internal/private', { mayTrainOnYourPrompts: true }),
    ]);

    const ids = await candidateResultIds([
      'provider/allowed',
      'provider/training',
      'kilo-internal/private',
    ]);

    expect(ids).toEqual(['provider/allowed', 'kilo-internal/private']);
    expect(mockAvailability).toHaveBeenCalledTimes(1);
    expect(mockAvailability.mock.calls[0][0].map(model => model.id)).toEqual(['provider/training']);
    expect(mockAvailability.mock.calls[0][1]).toEqual(['openai']);
  });

  it('skips data-collection rescue when no passing base candidate may train', async () => {
    mockContext.organization.settings = { data_collection: 'deny' };
    mockCatalog = {
      fixtureCatalogMarker: 'preserved',
      data: [catalogModel('provider/allowed')],
    };

    await expect(candidateResultIds(['provider/allowed'])).resolves.toEqual(['provider/allowed']);
    expect(mockEnabledKeys).not.toHaveBeenCalled();
    expect(mockDirectByokCatalogServing).not.toHaveBeenCalled();
    expect(mockAvailability).not.toHaveBeenCalled();
  });

  it('loads bespoke direct BYOK models only for a missing direct BYOK candidate', async () => {
    mockCatalog = {
      fixtureCatalogMarker: 'preserved',
      data: [catalogModel('provider/allowed')],
    };
    await expect(candidateResultIds(['provider/allowed'])).resolves.toEqual(['provider/allowed']);
    expect(mockByok).not.toHaveBeenCalled();

    mockByok.mockResolvedValueOnce([
      catalogModel('synthetic/private-model', { hasUserByokAvailable: true }),
    ]);
    const result = await producer.getAvailableModelsForOrganization(
      'fixture-org',
      subject,
      'member',
      {
        countryCode: null,
        includeEnkrypt: false,
        candidateModelIds: new Set(['synthetic/private-model']),
      }
    );

    expect(result.data.map(model => model.id)).toEqual(['synthetic/private-model']);
    expect(result.data[0].hasUserByokAvailable).toBe(true);
    expect(mockByok).toHaveBeenCalledTimes(1);
  });

  it('keeps a direct BYOK model marked available during rescue tagging', async () => {
    mockContext.organization.settings = { data_collection: 'deny' };
    mockCatalog = {
      fixtureCatalogMarker: 'preserved',
      data: [
        catalogModel('provider/allowed'),
        catalogModel('provider/training', { mayTrainOnYourPrompts: true }),
      ],
    };
    mockByok.mockResolvedValueOnce([
      catalogModel('synthetic/private-model', { hasUserByokAvailable: true }),
    ]);

    const result = await producer.getAvailableModelsForOrganization(
      'fixture-org',
      subject,
      'member',
      {
        countryCode: null,
        includeEnkrypt: false,
        candidateModelIds: new Set([
          'provider/allowed',
          'provider/training',
          'synthetic/private-model',
        ]),
      }
    );

    expect(result.data.map(model => model.id)).toEqual([
      'provider/allowed',
      'synthetic/private-model',
    ]);
    expect(result.data[1].hasUserByokAvailable).toBe(true);
  });

  it('tags BYOK availability only for candidates blocked by BYOK-only rules', async () => {
    mockProviderRoutes = {
      'openai/gpt-5.5': new Set(['amazon-bedrock']),
      'openai/gpt-5.3': new Set(['amazon-bedrock', 'azure']),
    };
    mockCatalog = {
      fixtureCatalogMarker: 'preserved',
      data: [catalogModel('openai/gpt-5.5'), catalogModel('openai/gpt-5.3')],
    };
    mockAvailability.mockImplementationOnce(async models =>
      models.map(model => ({
        ...model,
        hasUserByokAvailable: model.id === 'openai/gpt-5.5',
      }))
    );

    const ids = await candidateResultIds(['openai/gpt-5.5', 'openai/gpt-5.3']);

    expect(ids).toEqual(['openai/gpt-5.5', 'openai/gpt-5.3']);
    expect(mockAvailability).toHaveBeenCalledTimes(1);
    expect(mockAvailability.mock.calls[0][0].map(model => model.id)).toEqual(['openai/gpt-5.5']);
  });

  it('skips public custom LLM catalog models when pre-tagging enterprise-dependent BYOK candidates', async () => {
    mockProviderRoutes = {
      'vendor/claude-custom': new Set(['anthropic']),
    };
    mockCatalog = {
      fixtureCatalogMarker: 'preserved',
      data: [catalogModel('vendor/claude-custom', { isCustomLlm: true })],
    };

    const ids = await candidateResultIds(['vendor/claude-custom']);

    expect(ids).toEqual(['vendor/claude-custom']);
    expect(mockAvailability).not.toHaveBeenCalled();
    expect(mockPrepareChatGpt).not.toHaveBeenCalled();
    expect(mockPrepareClaude).not.toHaveBeenCalled();
  });

  it('tags a connection before an enterprise-dependent BYOK-only rule', async () => {
    mockProviderRoutes = {
      'anthropic/claude-opus-5': new Set(['anthropic']),
    };
    mockCatalog = {
      fixtureCatalogMarker: 'preserved',
      data: [catalogModel('anthropic/claude-opus-5')],
    };
    mockTagClaude.mockImplementationOnce(async (_owner, models) =>
      models.map(model =>
        model.id === 'anthropic/claude-opus-5' ? { ...model, hasUserByokAvailable: true } : model
      )
    );
    const ids = await candidateResultIds(['anthropic/claude-opus-5']);

    expect(ids).toEqual(['anthropic/claude-opus-5']);
    expect(mockIsNonTrialEnterprise).not.toHaveBeenCalled();
  });

  it('tags availability only for candidates refused by gateway settings', async () => {
    mockContext.organization.settings = { data_region: 'eu' };
    mockKiloRouteIneligible = ['provider/us-only'];
    mockCatalog = {
      fixtureCatalogMarker: 'preserved',
      data: [catalogModel('provider/allowed'), catalogModel('provider/us-only')],
    };
    mockAvailability.mockImplementationOnce(async models =>
      models.map(model => ({
        ...model,
        hasUserByokAvailable: model.id === 'provider/us-only',
      }))
    );

    const ids = await candidateResultIds(['provider/allowed', 'provider/us-only']);

    expect(ids).toEqual(['provider/allowed', 'provider/us-only']);
    expect(mockAvailability).toHaveBeenCalledTimes(1);
    expect(mockAvailability.mock.calls[0][0].map(model => model.id)).toEqual(['provider/us-only']);
    expect(mockPrepareChatGpt).toHaveBeenCalledTimes(1);
    expect(mockPrepareClaude).toHaveBeenCalledTimes(1);
  });

  it('matches full catalog membership filtered to the candidate ids', async () => {
    mockCatalog = {
      fixtureCatalogMarker: 'preserved',
      data: [
        catalogModel('provider/allowed'),
        catalogModel('provider/blocked'),
        catalogModel('provider/training'),
      ],
    };
    mockByok.mockResolvedValueOnce([
      catalogModel('synthetic/private-model', { hasUserByokAvailable: true }),
    ]);
    mockByok.mockResolvedValueOnce([
      catalogModel('synthetic/private-model', { hasUserByokAvailable: true }),
    ]);
    const candidateIds = new Set([
      'provider/allowed',
      'provider/blocked',
      'provider/training',
      'kilo-internal/private',
      'synthetic/private-model',
    ]);

    const full = await producer.getAvailableModelsForOrganization(
      'fixture-org',
      subject,
      'member',
      { countryCode: null, includeEnkrypt: false }
    );
    const candidate = await producer.getAvailableModelsForOrganization(
      'fixture-org',
      subject,
      'member',
      { countryCode: null, includeEnkrypt: false, candidateModelIds: candidateIds }
    );

    expect(candidate.data.map(model => model.id)).toEqual(
      full.data.map(model => model.id).filter(id => candidateIds.has(id))
    );
    expect(mockCustom).toHaveBeenLastCalledWith(
      'fixture-org',
      ['fixture-group'],
      null,
      candidateIds
    );
  });
});
