import { beforeEach, describe, expect, test } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import type { OpenRouterCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import { resetClaudeBillingByokEligibilityCacheForTest } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/byok-eligibility-cache';
import { resetOpenAiChatGptByokEligibilityCacheForTest } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/byok-eligibility-cache';
import { db as fakeDb } from '@kilocode/web-shared/lib/drizzle';
import { createAdmissionSharedReads, startModelAndEligibilityChecks } from './admission';

const mockGetOrganizationGroupPolicyContext = jest.fn();
jest.mock(
  '@kilocode/web-shared/lib/organizations/organization-group-policy-context.server',
  () => ({
    getOrganizationGroupPolicyContext: (...args: unknown[]) =>
      mockGetOrganizationGroupPolicyContext(...args),
  })
);

jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  const db = { id: 'database' };
  return { db, readDb: db };
});

const mockGetEnabledByokProviders = jest.fn();
const mockGetModelUserByokProviders = jest.fn();
const mockAddUserByokAvailability = jest.fn(async (models: unknown[]) => models);
const mockAddDirectByokCatalogAvailability = jest.fn((models: unknown[]) => models);
const mockHasInferenceProviderUserByokForModel = jest.fn(async () => false);
jest.mock('@kilocode/web-shared/lib/ai-gateway/byok', () => ({
  getEnabledByokProviders: (...args: unknown[]) => mockGetEnabledByokProviders(...args),
  getModelUserByokProviders: (...args: unknown[]) => mockGetModelUserByokProviders(...args),
  addUserByokAvailability: (models: unknown[]) => mockAddUserByokAvailability(models),
  addDirectByokCatalogAvailability: (models: unknown[]) =>
    mockAddDirectByokCatalogAvailability(models),
  hasInferenceProviderUserByokForModel: () => mockHasInferenceProviderUserByokForModel(),
}));

const mockGetAllowedDirectByokCatalogServing = jest.fn();
const mockGetAllowedDirectByokCatalogModelIds = jest.fn();
jest.mock(
  '@kilocode/web-shared/lib/ai-gateway/byok/organization-inference-provider-user-byok',
  () => ({
    getAllowedDirectByokCatalogServing: (...args: unknown[]) =>
      mockGetAllowedDirectByokCatalogServing(...args),
    getAllowedDirectByokCatalogModelIds: (...args: unknown[]) =>
      mockGetAllowedDirectByokCatalogModelIds(...args),
  })
);

const mockGetDirectByokModels = jest.fn();
const mockGetDirectByokModelsForUser = jest.fn();
const mockGetDirectByokCatalogServingForKeys = jest.fn();
const mockGetDirectByokCatalogModelIds = jest.fn();
const mockGetDirectByokModel = jest.fn();
const mockFindDirectByokProvider = jest.fn();
const mockGetByokPrivateProviders = jest.fn();
const mockSupportsCatalogMode = jest.fn();
const mockServesModelInCatalogMode = jest.fn();
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/direct-byok', () => ({
  getDirectByokModels: (...args: unknown[]) => mockGetDirectByokModels(...args),
  getDirectByokModelsForUser: (...args: unknown[]) => mockGetDirectByokModelsForUser(...args),
  getDirectByokCatalogServingForKeys: (...args: unknown[]) =>
    mockGetDirectByokCatalogServingForKeys(...args),
  getDirectByokCatalogModelIds: (...args: unknown[]) => mockGetDirectByokCatalogModelIds(...args),
  getDirectByokModel: (...args: unknown[]) => mockGetDirectByokModel(...args),
  findDirectByokProvider: (...args: unknown[]) => mockFindDirectByokProvider(...args),
  getByokPrivateProviders: (...args: unknown[]) => mockGetByokPrivateProviders(...args),
  supportsCatalogMode: (...args: unknown[]) => mockSupportsCatalogMode(...args),
  servesModelInCatalogMode: (...args: unknown[]) => mockServesModelInCatalogMode(...args),
}));

const mockGetGrantedClaudeBillingConnection = jest.fn();
jest.mock('@kilocode/web-shared/lib/ai-gateway/claude-billing/store', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/ai-gateway/claude-billing/store'),
  getGrantedClaudeBillingConnection: (...args: unknown[]) =>
    mockGetGrantedClaudeBillingConnection(...args),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/claude-billing/operator', () => ({
  isClaudeOperatorConfigured: () => true,
}));

const mockResolveClaudeBillingModel = jest.fn();
jest.mock('@kilocode/web-shared/lib/ai-gateway/claude-billing/routing', () => ({
  resolveClaudeBillingModel: (...args: unknown[]) => mockResolveClaudeBillingModel(...args),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/connector', () => ({
  resolveConnectionConnector: jest.fn(async () => ({ kind: 'present' })),
}));

const mockReadOpenAiChatGptStoredConnection = jest.fn();
const mockGetOpenAiChatGptStoredConnection = jest.fn();
jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store'),
  readOpenAiChatGptStoredConnection: (...args: unknown[]) =>
    mockReadOpenAiChatGptStoredConnection(...args),
  getOpenAiChatGptStoredConnection: (...args: unknown[]) =>
    mockGetOpenAiChatGptStoredConnection(...args),
}));

const mockReadOpenAiChatGptPartnerKey = jest.fn();
jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/upstream', () => ({
  OPENAI_CHATGPT_API_URL: 'https://api.openai.com/v1',
  readOpenAiChatGptPartnerKey: (...args: unknown[]) => mockReadOpenAiChatGptPartnerKey(...args),
}));

const mockGetOpenAiChatGptCandidateModel = jest.fn();
jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing'),
  getOpenAiChatGptCandidateModel: (...args: unknown[]) =>
    mockGetOpenAiChatGptCandidateModel(...args),
}));

const mockIsOpenAiModelServed = jest.fn();
jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/served-models', () => ({
  isOpenAiModelServed: (...args: unknown[]) => mockIsOpenAiModelServed(...args),
}));

const mockGetEnhancedOpenRouterModels = jest.fn();
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/openrouter', () => ({
  getEnhancedOpenRouterModels: (...args: unknown[]) => mockGetEnhancedOpenRouterModels(...args),
  buildAutoModelCatalogEntry: (model: { id: string; name: string }) => ({
    id: model.id,
    name: model.name,
  }),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/is-free-model', () => ({
  isFreeModel: jest.fn(async () => false),
  isDeniedByProviderPrivacy: jest.fn(async () => false),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-llm/listAvailableCustomLlms', () => ({
  listAvailableCustomLlms: jest.fn(async () => []),
}));

const mockWithoutUnservableByokOnlyModels = jest.fn(async (models: unknown[]) => models);
jest.mock('@kilocode/web-shared/lib/ai-gateway/catalog-visibility', () => ({
  withoutUnservableByokOnlyModels: (models: unknown[]) =>
    mockWithoutUnservableByokOnlyModels(models),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-routing-models', () => ({
  addAutoRoutingModels: jest.fn(async (models: unknown[]) => models),
  addCustomRouterModels: jest.fn((models: unknown[]) => models),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-routers', () => ({
  listUsableCustomRouters: jest.fn(async () => []),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/local-fake-llm', () => ({
  appendLocalFakeDeterministicCatalogModels: jest.fn((models: unknown[]) => models),
}));

const policyContext = {
  organization: {
    id: 'org-1',
    plan: 'pro',
    settings: {},
  },
  defaultPolicies: [],
  groups: [],
  policyRevision: 1,
} as never;

function makeModel(id: string): OpenRouterCatalogModel {
  return {
    id,
    name: id,
    created: 0,
    description: '',
    architecture: {
      input_modalities: ['text'],
      output_modalities: ['text'],
      tokenizer: 'test',
    },
    top_provider: { is_moderated: false },
    pricing: { prompt: '0', completion: '0' },
    context_length: 0,
    supported_parameters: ['tools'],
  };
}

function connectedClaudeGrant() {
  return {
    connection: { status: 'connected', created_by: 'connector' },
    grant: {
      kilo_user_id: null,
      organization_id: 'org-1',
      created_by: 'grant-writer',
    },
    connector: { kind: 'present' },
  };
}

function ownerKey(owner: {
  kiloUserId?: string;
  organizationId?: string | null;
  scope?: 'shared_services';
}): string {
  if (owner.scope === 'shared_services') return `shared-services:${owner.organizationId}`;
  return `${owner.kiloUserId}:${owner.organizationId ?? 'personal'}`;
}

const enabledKey = { providerId: 'opencode-go', serveCatalogModels: false } as const;

let chatGptOwnersRead: string[];

beforeEach(() => {
  jest.clearAllMocks();
  resetClaudeBillingByokEligibilityCacheForTest();
  resetOpenAiChatGptByokEligibilityCacheForTest();
  chatGptOwnersRead = [];

  mockGetOrganizationGroupPolicyContext.mockResolvedValue(policyContext);
  mockGetEnabledByokProviders.mockResolvedValue([enabledKey]);
  mockGetModelUserByokProviders.mockResolvedValue([]);
  mockGetAllowedDirectByokCatalogServing.mockResolvedValue(new Map());
  mockGetAllowedDirectByokCatalogModelIds.mockResolvedValue(new Set());
  mockGetDirectByokModels.mockResolvedValue([]);
  mockGetDirectByokModelsForUser.mockResolvedValue([]);
  mockGetDirectByokCatalogServingForKeys.mockResolvedValue(new Map());
  mockGetDirectByokCatalogModelIds.mockResolvedValue(new Set());
  mockGetDirectByokModel.mockResolvedValue(null);
  mockFindDirectByokProvider.mockImplementation((providerId: string) =>
    providerId === 'opencode-go' ? { id: providerId } : undefined
  );
  mockGetByokPrivateProviders.mockReturnValue([]);
  mockSupportsCatalogMode.mockReturnValue(true);
  mockServesModelInCatalogMode.mockReturnValue(false);
  mockGetEnhancedOpenRouterModels.mockResolvedValue({ data: [makeModel('openai/gpt-5')] });
  mockWithoutUnservableByokOnlyModels.mockImplementation(async (models: unknown[]) => models);
  mockGetGrantedClaudeBillingConnection.mockImplementation(async (owner: { kind: string }) =>
    owner.kind === 'organization' ? connectedClaudeGrant() : null
  );
  mockResolveClaudeBillingModel.mockResolvedValue('claude-sonnet-4');
  mockReadOpenAiChatGptPartnerKey.mockResolvedValue('partner-key');
  mockGetOpenAiChatGptCandidateModel.mockImplementation(
    async (_apiKind: unknown, modelId: string) =>
      modelId.startsWith('openai/') ? modelId.slice('openai/'.length) : null
  );
  mockIsOpenAiModelServed.mockResolvedValue(true);
  mockReadOpenAiChatGptStoredConnection.mockImplementation(
    async (owner: Parameters<typeof ownerKey>[0]) => {
      chatGptOwnersRead.push(ownerKey(owner));
      return null;
    }
  );
  mockGetOpenAiChatGptStoredConnection.mockImplementation(
    async (owner: Parameters<typeof ownerKey>[0]) => {
      chatGptOwnersRead.push(ownerKey(owner));
      return null;
    }
  );
});

function catalogServingReadCount(): number {
  return (
    mockGetAllowedDirectByokCatalogServing.mock.calls.length +
    mockGetAllowedDirectByokCatalogModelIds.mock.calls.length +
    mockGetDirectByokCatalogServingForKeys.mock.calls.length +
    mockGetDirectByokCatalogModelIds.mock.calls.length
  );
}

describe('AdmissionSharedReads catalog serving cache', () => {
  test('reloads catalog serving when keys or policy differ', async () => {
    const sharedReads = createAdmissionSharedReads({
      organizationId: 'org-1',
      kiloUserId: 'user-1',
    });
    const firstKeys = [enabledKey];
    const secondKeys = [
      { providerId: 'private-other-provider', serveCatalogModels: true } as const,
    ];
    const firstPolicy = { id: 'policy-1' } as never;
    const secondPolicy = { id: 'policy-2' } as never;

    await sharedReads.loadDirectByokCatalogServing!(firstKeys, firstPolicy);
    await sharedReads.loadDirectByokCatalogServing!(firstKeys, firstPolicy);
    expect(mockGetAllowedDirectByokCatalogServing).toHaveBeenCalledTimes(1);

    await sharedReads.loadDirectByokCatalogServing!(secondKeys, firstPolicy);
    await sharedReads.loadDirectByokCatalogServing!(secondKeys, secondPolicy);
    expect(mockGetAllowedDirectByokCatalogServing).toHaveBeenCalledTimes(3);
  });
});

describe('startModelAndEligibilityChecks shared reads', () => {
  test('shares organization policy, BYOK, catalog serving, Claude billing and ChatGPT reads once', async () => {
    const [modelResult, eligibilityResult] = await Promise.allSettled(
      startModelAndEligibilityChecks({
        modelId: 'openai/gpt-5',
        organizationId: 'org-1',
        modelPayer: { kiloUserId: 'user-1', organizationId: 'org-1' },
        eligibilityUser: { id: 'user-1' },
      })
    );

    expect(modelResult).toEqual({ status: 'fulfilled', value: true });
    expect(eligibilityResult.status).toBe('fulfilled');
    expect(mockGetOrganizationGroupPolicyContext).toHaveBeenCalledTimes(1);
    expect(mockGetOrganizationGroupPolicyContext).toHaveBeenCalledWith({
      organizationId: 'org-1',
      subject: { type: 'member', kiloUserId: 'user-1', allowNonMember: false },
      fromDb: fakeDb,
    });
    expect(mockGetEnabledByokProviders).toHaveBeenCalledTimes(1);
    expect(mockGetEnabledByokProviders).toHaveBeenCalledWith(fakeDb, {
      type: 'organization',
      id: 'org-1',
    });
    expect(catalogServingReadCount()).toBe(1);
    expect(mockGetGrantedClaudeBillingConnection).toHaveBeenCalledTimes(1);
    expect(mockGetGrantedClaudeBillingConnection).toHaveBeenCalledWith(
      { kind: 'organization', organizationId: 'org-1' },
      fakeDb
    );
    expect(chatGptOwnersRead).toEqual(['user-1:org-1']);
  });

  test('shares personal BYOK, catalog serving and connection reads once', async () => {
    mockWithoutUnservableByokOnlyModels.mockResolvedValue([]);

    const [modelResult, eligibilityResult] = await Promise.allSettled(
      startModelAndEligibilityChecks({
        modelId: 'openai/gpt-5',
        organizationId: null,
        modelPayer: { kiloUserId: 'user-1', organizationId: null },
        eligibilityUser: { id: 'user-1' },
      })
    );

    expect(modelResult).toEqual({ status: 'fulfilled', value: false });
    expect(eligibilityResult.status).toBe('fulfilled');
    expect(mockGetOrganizationGroupPolicyContext).not.toHaveBeenCalled();
    expect(mockGetEnabledByokProviders).toHaveBeenCalledTimes(1);
    expect(mockGetEnabledByokProviders).toHaveBeenCalledWith(fakeDb, {
      type: 'user',
      id: 'user-1',
    });
    expect(mockGetDirectByokModels).toHaveBeenCalledTimes(1);
    expect(mockGetDirectByokModels).toHaveBeenCalledWith([enabledKey]);
    expect(catalogServingReadCount()).toBe(1);
    expect(mockGetGrantedClaudeBillingConnection).toHaveBeenCalledTimes(1);
    expect(mockGetGrantedClaudeBillingConnection).toHaveBeenCalledWith(
      { kind: 'personal', kiloUserId: 'user-1' },
      fakeDb
    );
    expect(chatGptOwnersRead).toEqual(['user-1:personal']);
  });

  test('falls back to allowNonMember only after the shared policy read rejects UNAUTHORIZED', async () => {
    mockGetOrganizationGroupPolicyContext.mockImplementation(
      async ({ subject }: { subject?: { allowNonMember?: boolean } }) => {
        if (subject?.allowNonMember !== true) {
          throw new TRPCError({
            code: 'UNAUTHORIZED',
            message: 'You do not have direct access to this organization',
          });
        }
        return policyContext;
      }
    );

    const [modelResult, eligibilityResult] = await Promise.allSettled(
      startModelAndEligibilityChecks({
        modelId: 'openai/gpt-5',
        organizationId: 'org-1',
        modelPayer: { kiloUserId: 'user-1', organizationId: 'org-1' },
        eligibilityUser: { id: 'user-1' },
      })
    );

    expect(modelResult).toEqual({ status: 'fulfilled', value: false });
    expect(eligibilityResult.status).toBe('fulfilled');
    expect(mockGetOrganizationGroupPolicyContext).toHaveBeenCalledTimes(2);
    expect(mockGetOrganizationGroupPolicyContext.mock.calls[0]?.[0]).toEqual({
      organizationId: 'org-1',
      subject: { type: 'member', kiloUserId: 'user-1', allowNonMember: false },
      fromDb: fakeDb,
    });
    expect(mockGetOrganizationGroupPolicyContext.mock.calls[1]?.[0]).toEqual({
      organizationId: 'org-1',
      subject: { type: 'member', kiloUserId: 'user-1', allowNonMember: true },
      fromDb: fakeDb,
    });
  });

  test('propagates a non-UNAUTHORIZED shared policy failure without member fallback', async () => {
    mockGetOrganizationGroupPolicyContext.mockRejectedValue(
      new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' })
    );

    const [modelResult, eligibilityResult] = await Promise.allSettled(
      startModelAndEligibilityChecks({
        modelId: 'openai/gpt-5',
        organizationId: 'org-1',
        modelPayer: { kiloUserId: 'user-1', organizationId: 'org-1' },
        eligibilityUser: { id: 'user-1' },
      })
    );

    expect(modelResult).toEqual({ status: 'fulfilled', value: false });
    expect(eligibilityResult.status).toBe('rejected');
    expect(mockGetOrganizationGroupPolicyContext).toHaveBeenCalledTimes(1);
    expect(mockGetOrganizationGroupPolicyContext).toHaveBeenCalledWith({
      organizationId: 'org-1',
      subject: { type: 'member', kiloUserId: 'user-1', allowNonMember: false },
      fromDb: fakeDb,
    });
  });

  test('keeps shared-services and member ChatGPT connection reads isolated', async () => {
    const [, eligibilityResult] = await Promise.allSettled(
      startModelAndEligibilityChecks({
        modelId: 'openai/gpt-5',
        organizationId: 'org-1',
        modelPayer: { kiloUserId: 'user-1', organizationId: 'org-1' },
        eligibilityUser: { id: 'user-1' },
        includeSharedServicesConnection: true,
      })
    );

    expect(eligibilityResult.status).toBe('fulfilled');
    expect(chatGptOwnersRead.sort()).toEqual(['shared-services:org-1', 'user-1:org-1']);
  });
});
