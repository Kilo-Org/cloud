const mockIsFreeModel = jest.fn();
const mockGetModelUserByokProviders = jest.fn();
const mockGetUserByokProviderIds = jest.fn();
const mockGetOrganizationByokProviderIds = jest.fn();
const mockGetEnabledByokProviders = jest.fn();

jest.mock('@kilocode/web-shared/lib/ai-gateway/is-free-model', () => ({
  isFreeModel: (...args: unknown[]) => mockIsFreeModel(...args),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/byok', () => ({
  getModelUserByokProviders: (...args: unknown[]) => mockGetModelUserByokProviders(...args),
  getUserByokProviderIds: (...args: unknown[]) => mockGetUserByokProviderIds(...args),
  getOrganizationByokProviderIds: (...args: unknown[]) =>
    mockGetOrganizationByokProviderIds(...args),
  getEnabledByokProviders: (...args: unknown[]) => mockGetEnabledByokProviders(...args),
}));

const mockGetDirectByokModel = jest.fn();
const mockSupportsCatalogMode = jest.fn();
const mockGetDirectByokCatalogModelIds = jest.fn();
const mockGetAllowedDirectByokCatalogModelIds = jest.fn();
const mockIsCustomLlm = jest.fn();

jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog', () => ({
  isCustomLlm: (...args: unknown[]) => mockIsCustomLlm(...args),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/direct-byok', () => ({
  getDirectByokModel: (...args: unknown[]) => mockGetDirectByokModel(...args),
  findDirectByokProvider: (providerId: string) => ({ id: providerId }),
  getByokPrivateProviders: (keys: { providerId: string; privateProvider?: unknown }[]) =>
    keys.flatMap(key => (key.privateProvider ? [{ id: key.providerId }] : [])),
  supportsCatalogMode: (...args: unknown[]) => mockSupportsCatalogMode(...args),
  servesModelInCatalogMode: (key: { serveCatalogModels: boolean }, provider: unknown) =>
    key.serveCatalogModels && mockSupportsCatalogMode(provider) === true,
  getDirectByokCatalogModelIds: (...args: unknown[]) => mockGetDirectByokCatalogModelIds(...args),
}));

jest.mock(
  '@kilocode/web-shared/lib/ai-gateway/byok/organization-inference-provider-user-byok',
  () => ({
    getAllowedDirectByokCatalogModelIds: (...args: unknown[]) =>
      mockGetAllowedDirectByokCatalogModelIds(...args),
  })
);

const mockCanRouteToVercel = jest.fn();
const mockResolveOrganizationMemberModelPolicy = jest.fn();
const mockGetEffectiveModelDecision = jest.fn();

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/vercel', () => ({
  canRouteToVercel: (...args: unknown[]) => mockCanRouteToVercel(...args),
}));

jest.mock(
  '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server',
  () => ({
    resolveOrganizationMemberModelPolicy: (...args: unknown[]) =>
      mockResolveOrganizationMemberModelPolicy(...args),
    getEffectiveModelDecision: (...args: unknown[]) => mockGetEffectiveModelDecision(...args),
  })
);

const mockGetOpenAiChatGptStoredConnection = jest.fn();

jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store'),
  getOpenAiChatGptStoredConnection: (...args: unknown[]) =>
    mockGetOpenAiChatGptStoredConnection(...args),
}));

const mockOpenAiChatGptConnectorGone = jest.fn();

jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/connector', () => ({
  openAiChatGptConnectorGone: (...args: unknown[]) => mockOpenAiChatGptConnectorGone(...args),
}));

const mockReadOpenAiChatGptPartnerKey = jest.fn();
jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/upstream', () => ({
  OPENAI_CHATGPT_API_URL: 'https://api.openai.com/v1',
  readOpenAiChatGptPartnerKey: (...args: unknown[]) => mockReadOpenAiChatGptPartnerKey(...args),
}));

const mockIsOpenAiModelServed = jest.fn();
jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/served-models', () => ({
  isOpenAiModelServed: (...args: unknown[]) => mockIsOpenAiModelServed(...args),
  lookupOpenAiModelSupport: jest.fn(async () => null),
}));

const CONNECTED_CHATGPT = {
  connection: { status: 'connected' },
  isEnabled: true,
  createdBy: 'connector',
};

const mockGetClaudeBillingConnection = jest.fn();
const mockResolveClaudeBillingModel = jest.fn();
const mockResolveConnectionConnector = jest.fn();

jest.mock('@kilocode/web-shared/lib/ai-gateway/claude-billing/store', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/ai-gateway/claude-billing/store'),
  getGrantedClaudeBillingConnection: (...args: unknown[]) =>
    mockGetClaudeBillingConnection(...args),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/claude-billing/routing', () => ({
  resolveClaudeBillingModel: (...args: unknown[]) => mockResolveClaudeBillingModel(...args),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/connector', () => ({
  resolveConnectionConnector: (...args: unknown[]) => mockResolveConnectionConnector(...args),
}));

import { CredentialKmsError } from '@kilocode/web-shared/lib/ai-gateway/byok/kms-credential';
import {
  computeCloudAgentNextBalanceCheckEligibilities,
  computeCloudAgentNextBalanceCheckEligibility,
} from './balance-check-eligibility';

const PAID_MODEL = 'anthropic/claude-sonnet-4';
const ORG_POLICY = { policyRevision: 1 };

const fakeDb = {} as never;
const fakeUser = { id: 'user-1' };

/** A mocked stored row whose grant gives it to the same scope, so both views agree. */
function granted(row: Record<string, unknown> | null) {
  return row
    ? {
        connection: row,
        grant: {
          kilo_user_id: row.kilo_user_id ?? null,
          organization_id: row.organization_id ?? null,
          created_by: row.created_by ?? '',
        },
      }
    : null;
}

beforeEach(() => {
  jest.resetAllMocks();
  mockIsFreeModel.mockResolvedValue(false);
  mockGetModelUserByokProviders.mockResolvedValue([]);
  mockGetUserByokProviderIds.mockResolvedValue([]);
  mockGetOrganizationByokProviderIds.mockResolvedValue([]);
  mockGetEnabledByokProviders.mockResolvedValue([]);
  mockGetDirectByokModel.mockResolvedValue(null);
  mockSupportsCatalogMode.mockReturnValue(false);
  mockGetDirectByokCatalogModelIds.mockResolvedValue(new Set());
  mockGetAllowedDirectByokCatalogModelIds.mockResolvedValue(new Set());
  mockIsCustomLlm.mockResolvedValue(false);
  mockResolveOrganizationMemberModelPolicy.mockResolvedValue(ORG_POLICY);
  mockGetEffectiveModelDecision.mockResolvedValue({ allowed: true });
  mockGetOpenAiChatGptStoredConnection.mockResolvedValue(null);
  mockOpenAiChatGptConnectorGone.mockResolvedValue(false);
  mockReadOpenAiChatGptPartnerKey.mockResolvedValue('partner-key');
  mockIsOpenAiModelServed.mockResolvedValue(true);
  mockResolveConnectionConnector.mockResolvedValue({ kind: 'unrecorded' });
});

describe('computeCloudAgentNextBalanceCheckEligibility', () => {
  it('returns isFree and skips BYOK when the model is free', async () => {
    mockIsFreeModel.mockResolvedValueOnce(true);

    const result = await computeCloudAgentNextBalanceCheckEligibility({
      fromDb: fakeDb,
      user: fakeUser,
      modelId: 'kilo/free-model',
    });

    expect(result).toEqual({ isFree: true, hasUserByokAvailable: false });
    expect(mockGetModelUserByokProviders).not.toHaveBeenCalled();
  });

  it('returns hasUserByokAvailable: true for a paid model with a matching enabled user BYOK provider', async () => {
    mockGetModelUserByokProviders.mockResolvedValueOnce(['openrouter']);
    mockGetEnabledByokProviders.mockResolvedValueOnce([
      { providerId: 'openrouter', serveCatalogModels: false },
    ]);

    const result = await computeCloudAgentNextBalanceCheckEligibility({
      fromDb: fakeDb,
      user: fakeUser,
      modelId: PAID_MODEL,
    });

    expect(result).toEqual({ isFree: false, hasUserByokAvailable: true });
  });

  it('returns hasUserByokAvailable: false for a paid model with no matching BYOK provider', async () => {
    mockGetModelUserByokProviders.mockResolvedValueOnce(['openrouter']);
    mockGetEnabledByokProviders.mockResolvedValueOnce([
      { providerId: 'anthropic', serveCatalogModels: false },
    ]);

    const result = await computeCloudAgentNextBalanceCheckEligibility({
      fromDb: fakeDb,
      user: fakeUser,
      modelId: PAID_MODEL,
    });

    expect(result).toEqual({ isFree: false, hasUserByokAvailable: false });
  });

  it('returns hasUserByokAvailable: false for a paid model with no resolvable providers', async () => {
    mockGetEnabledByokProviders.mockResolvedValueOnce([
      { providerId: 'anthropic', serveCatalogModels: false },
    ]);
    mockGetModelUserByokProviders.mockResolvedValueOnce([]);

    const result = await computeCloudAgentNextBalanceCheckEligibility({
      fromDb: fakeDb,
      user: fakeUser,
      modelId: PAID_MODEL,
    });

    expect(result).toEqual({ isFree: false, hasUserByokAvailable: false });
    expect(mockGetModelUserByokProviders).toHaveBeenCalledWith(PAID_MODEL, new Set(['anthropic']));
  });

  it('skips model provider discovery when the owner has no enabled keys', async () => {
    const result = await computeCloudAgentNextBalanceCheckEligibility({
      fromDb: fakeDb,
      user: fakeUser,
      modelId: PAID_MODEL,
    });

    expect(result).toEqual({ isFree: false, hasUserByokAvailable: false });
    expect(mockGetEnabledByokProviders).toHaveBeenCalledWith(fakeDb, {
      type: 'user',
      id: fakeUser.id,
    });
    expect(mockGetUserByokProviderIds).not.toHaveBeenCalled();
    expect(mockGetModelUserByokProviders).not.toHaveBeenCalled();
  });

  it('uses organization BYOK providers for a paid model when organizationId is provided', async () => {
    mockGetModelUserByokProviders.mockResolvedValueOnce(['openrouter']);
    mockGetEnabledByokProviders.mockResolvedValueOnce([
      { providerId: 'openrouter', serveCatalogModels: false },
    ]);

    const result = await computeCloudAgentNextBalanceCheckEligibility({
      fromDb: fakeDb,
      user: fakeUser,
      modelId: PAID_MODEL,
      organizationId: 'org-1',
    });

    expect(result).toEqual({ isFree: false, hasUserByokAvailable: true });
    expect(mockGetEnabledByokProviders).toHaveBeenCalledWith(fakeDb, {
      type: 'organization',
      id: 'org-1',
    });
    expect(mockGetOrganizationByokProviderIds).not.toHaveBeenCalled();
    expect(mockGetUserByokProviderIds).not.toHaveBeenCalled();
  });

  it('counts a connected ChatGPT connection for an OpenAI model', async () => {
    mockGetOpenAiChatGptStoredConnection.mockResolvedValue(CONNECTED_CHATGPT);

    const result = await computeCloudAgentNextBalanceCheckEligibility({
      fromDb: fakeDb,
      user: fakeUser,
      modelId: 'openai/gpt-5',
    });

    expect(result).toEqual({ isFree: false, hasUserByokAvailable: true });
    expect(mockGetOpenAiChatGptStoredConnection).toHaveBeenCalledWith({
      kiloUserId: fakeUser.id,
      organizationId: null,
    });
    expect(mockOpenAiChatGptConnectorGone).not.toHaveBeenCalled();
  });

  it('does not count an unserved OpenAI model', async () => {
    mockGetOpenAiChatGptStoredConnection.mockResolvedValue(CONNECTED_CHATGPT);
    mockIsOpenAiModelServed.mockResolvedValueOnce(false);

    const result = await computeCloudAgentNextBalanceCheckEligibility({
      fromDb: fakeDb,
      user: fakeUser,
      modelId: 'openai/gpt-5.6-luna-pro',
    });

    expect(result).toEqual({ isFree: false, hasUserByokAvailable: false });
    expect(mockIsOpenAiModelServed).toHaveBeenCalledWith('gpt-5.6-luna-pro', {
      partnerKeyVerified: true,
    });
    expect(mockGetOpenAiChatGptStoredConnection).not.toHaveBeenCalled();
  });

  it('does not count ChatGPT when no partner key is configured', async () => {
    mockGetOpenAiChatGptStoredConnection.mockResolvedValue(CONNECTED_CHATGPT);
    mockReadOpenAiChatGptPartnerKey.mockResolvedValueOnce(null);

    const result = await computeCloudAgentNextBalanceCheckEligibility({
      fromDb: fakeDb,
      user: fakeUser,
      modelId: 'openai/gpt-5',
    });

    expect(result).toEqual({ isFree: false, hasUserByokAvailable: false });
    expect(mockReadOpenAiChatGptPartnerKey).toHaveBeenCalledTimes(1);
    expect(mockIsOpenAiModelServed).not.toHaveBeenCalled();
    expect(mockGetOpenAiChatGptStoredConnection).not.toHaveBeenCalled();
  });

  it('does not consult the ChatGPT partner key for non-OpenAI models', async () => {
    mockReadOpenAiChatGptPartnerKey.mockRejectedValue(new Error('partner key unavailable'));
    mockGetOpenAiChatGptStoredConnection.mockResolvedValue(CONNECTED_CHATGPT);

    const result = await computeCloudAgentNextBalanceCheckEligibility({
      fromDb: fakeDb,
      user: fakeUser,
      modelId: PAID_MODEL,
    });

    expect(result).toEqual({ isFree: false, hasUserByokAvailable: false });
    expect(mockReadOpenAiChatGptPartnerKey).not.toHaveBeenCalled();
    expect(mockIsOpenAiModelServed).not.toHaveBeenCalled();
    expect(mockGetOpenAiChatGptStoredConnection).not.toHaveBeenCalled();
  });

  it('does not count a ChatGPT connection the KMS service cannot open', async () => {
    mockGetOpenAiChatGptStoredConnection.mockRejectedValue(
      new CredentialKmsError(new Error('BYOK KMS /decrypt failed'))
    );

    const result = await computeCloudAgentNextBalanceCheckEligibility({
      fromDb: fakeDb,
      user: fakeUser,
      modelId: 'openai/gpt-5',
    });

    expect(result).toEqual({ isFree: false, hasUserByokAvailable: false });
  });

  it.each([
    ['unreadable', { kind: 'unreadable', causeName: 'kms', createdBy: 'connector' }],
    ['disabled', { kind: 'disabled' }],
    ['invalid', { kind: 'invalid' }],
  ] as const)('does not count a shared ChatGPT read that is %s', async (_label, read) => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const loadOpenAiChatGptStoredConnection = jest.fn(async () => read);

    const result = await computeCloudAgentNextBalanceCheckEligibility({
      fromDb: fakeDb,
      user: fakeUser,
      modelId: 'openai/gpt-5',
      sharedReads: { loadOpenAiChatGptStoredConnection },
    });

    expect(result).toEqual({ isFree: false, hasUserByokAvailable: false });
    expect(loadOpenAiChatGptStoredConnection).toHaveBeenCalledWith({
      kiloUserId: fakeUser.id,
      organizationId: null,
    });
    expect(mockGetOpenAiChatGptStoredConnection).not.toHaveBeenCalled();
    if (read.kind === 'unreadable') {
      expect(warn).toHaveBeenCalledTimes(1);
    } else {
      expect(warn).not.toHaveBeenCalled();
    }
    warn.mockRestore();
  });

  it('propagates a database failure reading the ChatGPT connection', async () => {
    mockGetOpenAiChatGptStoredConnection.mockRejectedValue(new Error('connection timeout'));

    await expect(
      computeCloudAgentNextBalanceCheckEligibility({
        fromDb: fakeDb,
        user: fakeUser,
        modelId: 'openai/gpt-5',
      })
    ).rejects.toThrow('connection timeout');
  });

  it("counts the organization's shared-services ChatGPT connection for service runs", async () => {
    mockGetOpenAiChatGptStoredConnection.mockImplementation(async (owner: { scope?: string }) =>
      owner.scope === 'shared_services' ? CONNECTED_CHATGPT : null
    );

    const eligibility = (includeSharedServicesConnection: boolean) =>
      computeCloudAgentNextBalanceCheckEligibility({
        fromDb: fakeDb,
        user: fakeUser,
        modelId: 'openai/gpt-5',
        organizationId: 'org-1',
        includeSharedServicesConnection,
      });

    expect(await eligibility(true)).toEqual({ isFree: false, hasUserByokAvailable: true });
    expect(await eligibility(false)).toEqual({ isFree: false, hasUserByokAvailable: false });
  });

  it('does not count the shared-services row when its connector is gone', async () => {
    mockGetOpenAiChatGptStoredConnection.mockImplementation(async (owner: { scope?: string }) =>
      owner.scope === 'shared_services' ? CONNECTED_CHATGPT : null
    );
    mockOpenAiChatGptConnectorGone.mockResolvedValue(true);

    const result = await computeCloudAgentNextBalanceCheckEligibility({
      fromDb: fakeDb,
      user: fakeUser,
      modelId: 'openai/gpt-5',
      organizationId: 'org-1',
      includeSharedServicesConnection: true,
    });

    expect(result).toEqual({ isFree: false, hasUserByokAvailable: false });
    expect(mockOpenAiChatGptConnectorGone).toHaveBeenCalledWith(CONNECTED_CHATGPT, fakeDb, 'org-1');
  });

  it('counts the shared-services row while its connector is present', async () => {
    mockGetOpenAiChatGptStoredConnection.mockImplementation(async (owner: { scope?: string }) =>
      owner.scope === 'shared_services' ? CONNECTED_CHATGPT : null
    );
    mockOpenAiChatGptConnectorGone.mockResolvedValue(false);

    const result = await computeCloudAgentNextBalanceCheckEligibility({
      fromDb: fakeDb,
      user: fakeUser,
      modelId: 'openai/gpt-5',
      organizationId: 'org-1',
      includeSharedServicesConnection: true,
    });

    expect(result).toEqual({ isFree: false, hasUserByokAvailable: true });
    expect(mockOpenAiChatGptConnectorGone).toHaveBeenCalledWith(CONNECTED_CHATGPT, fakeDb, 'org-1');
  });

  describe('Claude billing link', () => {
    const eligibility = (includeSharedServicesConnection: boolean, organizationId?: string) =>
      computeCloudAgentNextBalanceCheckEligibility({
        fromDb: fakeDb,
        user: fakeUser,
        modelId: PAID_MODEL,
        ...(organizationId ? { organizationId } : {}),
        includeSharedServicesConnection,
      });

    beforeEach(() => {
      mockResolveClaudeBillingModel.mockResolvedValue('claude-sonnet-4');
    });

    it("counts the organization's Claude link for every request in it", async () => {
      mockGetClaudeBillingConnection.mockImplementation(async (owner: { kind: string }) =>
        granted(owner.kind === 'organization' ? { status: 'connected' } : null)
      );
      expect(await eligibility(true, 'org-1')).toEqual({
        isFree: false,
        hasUserByokAvailable: true,
      });
      expect(await eligibility(false, 'org-1')).toEqual({
        isFree: false,
        hasUserByokAvailable: true,
      });
    });

    it("does not use the person's own Claude link for an organization request", async () => {
      mockGetClaudeBillingConnection.mockImplementation(async (owner: { kind: string }) =>
        granted(owner.kind === 'personal' ? { status: 'connected' } : null)
      );

      expect(await eligibility(true, 'org-1')).toEqual({
        isFree: false,
        hasUserByokAvailable: false,
      });
      expect(mockGetClaudeBillingConnection).toHaveBeenCalledWith(
        { kind: 'organization', organizationId: 'org-1' },
        fakeDb
      );
    });

    it("counts the person's own Claude link outside an organization", async () => {
      mockGetClaudeBillingConnection.mockImplementation(async (owner: { kind: string }) =>
        granted(owner.kind === 'personal' ? { status: 'connected' } : null)
      );

      expect(await eligibility(false)).toEqual({ isFree: false, hasUserByokAvailable: true });
      expect(mockGetClaudeBillingConnection).toHaveBeenCalledWith(
        { kind: 'personal', kiloUserId: fakeUser.id },
        fakeDb
      );
    });

    it('does not count an organization link whose recorded connector is gone', async () => {
      mockGetClaudeBillingConnection.mockImplementation(async () =>
        granted({ status: 'connected', created_by: 'connector' })
      );
      mockResolveConnectionConnector.mockResolvedValue({ kind: 'gone' });

      expect(await eligibility(true, 'org-1')).toEqual({
        isFree: false,
        hasUserByokAvailable: false,
        reconnectRequired: 'claude_billing',
      });
      expect(mockResolveConnectionConnector).toHaveBeenCalledWith('connector', fakeDb);
    });

    it('resolves the fallback connector from the payer connection creator, not the grant writer', async () => {
      mockGetClaudeBillingConnection.mockResolvedValue({
        connection: { status: 'connected', created_by: 'payer-connector' },
        grant: {
          kilo_user_id: null,
          organization_id: 'org-1',
          created_by: 'grant-writer',
        },
      });
      mockResolveConnectionConnector.mockImplementation(async (createdBy: string) =>
        createdBy === 'payer-connector' ? { kind: 'gone' } : { kind: 'present' }
      );

      expect(await eligibility(true, 'org-1')).toEqual({
        isFree: false,
        hasUserByokAvailable: false,
        reconnectRequired: 'claude_billing',
      });
      expect(mockResolveConnectionConnector).toHaveBeenCalledWith('payer-connector', fakeDb);
    });

    it('reuses the connector status projected by the billing grant query', async () => {
      mockGetClaudeBillingConnection.mockResolvedValue({
        ...granted({ status: 'connected', created_by: 'connector' }),
        connector: { kind: 'gone' },
      });

      expect(await eligibility(true, 'org-1')).toEqual({
        isFree: false,
        hasUserByokAvailable: false,
        reconnectRequired: 'claude_billing',
      });
      expect(mockResolveConnectionConnector).not.toHaveBeenCalled();
    });

    it('counts an organization link whose recorded connector still resolves', async () => {
      mockGetClaudeBillingConnection.mockImplementation(async (owner: { kind: string }) =>
        granted(
          owner.kind === 'organization' ? { status: 'connected', created_by: 'connector' } : null
        )
      );
      mockResolveConnectionConnector.mockResolvedValue({ kind: 'present' });

      expect(await eligibility(true, 'org-1')).toEqual({
        isFree: false,
        hasUserByokAvailable: true,
      });
    });

    it('does not count an organization link that cannot bill', async () => {
      mockGetClaudeBillingConnection.mockImplementation(async (owner: { kind: string }) =>
        granted(
          owner.kind === 'organization'
            ? { status: 'billing_unavailable' }
            : { status: 'connected' }
        )
      );
      expect(await eligibility(true, 'org-1')).toEqual({
        isFree: false,
        hasUserByokAvailable: false,
      });
    });
  });

  describe('direct BYOK key', () => {
    const DIRECT_MODEL = 'opencode-go/deepseek-v4.1-flash';
    const CATALOG_MODEL = 'deepseek/deepseek-v4.1-flash';
    const provider = { id: 'opencode-go' };
    const model = { id: 'deepseek-v4.1-flash' };

    function eligibility(modelId: string, organizationId?: string) {
      return computeCloudAgentNextBalanceCheckEligibility({
        fromDb: fakeDb,
        user: fakeUser,
        modelId,
        ...(organizationId ? { organizationId } : {}),
      });
    }

    beforeEach(() => {
      mockGetEnabledByokProviders.mockResolvedValue([
        { providerId: 'opencode-go', serveCatalogModels: false },
      ]);
      mockSupportsCatalogMode.mockImplementation(
        provider => (provider as { id: string }).id === 'opencode-go'
      );
    });

    it('counts an enabled key for its bespoke model', async () => {
      mockGetDirectByokModel.mockResolvedValue({ provider, model });
      mockGetEnabledByokProviders.mockResolvedValue([
        { providerId: 'opencode-go', serveCatalogModels: false },
      ]);

      expect(await eligibility(DIRECT_MODEL)).toEqual({
        isFree: false,
        hasUserByokAvailable: true,
      });
    });

    it('does not count a bespoke model when its key is in catalog mode', async () => {
      mockGetDirectByokModel.mockResolvedValue({ provider, model });
      mockSupportsCatalogMode.mockReturnValue(true);
      mockGetEnabledByokProviders.mockResolvedValue([
        { providerId: 'opencode-go', serveCatalogModels: true },
      ]);

      expect(await eligibility(DIRECT_MODEL)).toEqual({
        isFree: false,
        hasUserByokAvailable: false,
      });
    });

    it('does not count a bespoke model without an enabled key', async () => {
      mockGetEnabledByokProviders.mockResolvedValue([
        { providerId: 'openrouter', serveCatalogModels: false },
      ]);
      mockGetDirectByokModel.mockResolvedValue({ provider, model });

      expect(await eligibility(DIRECT_MODEL)).toEqual({
        isFree: false,
        hasUserByokAvailable: false,
      });
    });

    it("counts a private provider model of the organization's enabled private provider", async () => {
      const privateModel = 'private-a1b2c3d4e5/acme/coder';
      mockGetEnabledByokProviders.mockResolvedValue([
        { providerId: 'private-a1b2c3d4e5', serveCatalogModels: false, privateProvider: {} },
      ]);
      mockGetDirectByokModel.mockImplementation(
        async (_modelId: string, providers?: { id: string }[]) =>
          providers?.length ? { provider: providers[0], model: { id: 'acme/coder' } } : {}
      );

      expect(await eligibility(privateModel, 'org-1')).toEqual({
        isFree: false,
        hasUserByokAvailable: true,
      });
      expect(mockGetEnabledByokProviders).toHaveBeenCalledWith(fakeDb, {
        type: 'organization',
        id: 'org-1',
      });
    });

    it('counts a catalog model served by a catalog-mode key', async () => {
      mockGetDirectByokCatalogModelIds.mockResolvedValue(new Set([CATALOG_MODEL]));

      expect(await eligibility(CATALOG_MODEL)).toEqual({
        isFree: false,
        hasUserByokAvailable: true,
      });
      expect(mockGetDirectByokCatalogModelIds).toHaveBeenCalledWith({
        type: 'user',
        id: fakeUser.id,
      });
    });

    it('does not count a catalog model no key serves', async () => {
      expect(await eligibility(CATALOG_MODEL)).toEqual({
        isFree: false,
        hasUserByokAvailable: false,
      });
    });

    it('does not count a bespoke model a custom LLM owns', async () => {
      mockGetDirectByokModel.mockResolvedValue({ provider, model });
      mockGetEnabledByokProviders.mockResolvedValue([
        { providerId: 'opencode-go', serveCatalogModels: false },
      ]);
      mockIsCustomLlm.mockResolvedValue(true);

      expect(await eligibility(DIRECT_MODEL)).toEqual({
        isFree: false,
        hasUserByokAvailable: false,
      });
    });

    it('does not count a catalog model a custom LLM owns', async () => {
      mockGetDirectByokCatalogModelIds.mockResolvedValue(new Set([CATALOG_MODEL]));
      mockIsCustomLlm.mockResolvedValue(true);

      expect(await eligibility(CATALOG_MODEL)).toEqual({
        isFree: false,
        hasUserByokAvailable: false,
      });
    });

    it('applies the organization provider allow-list to catalog models', async () => {
      const policy = { policyRevision: 7 };
      mockResolveOrganizationMemberModelPolicy.mockResolvedValue(policy);
      mockGetAllowedDirectByokCatalogModelIds.mockResolvedValue(new Set([CATALOG_MODEL]));

      expect(await eligibility(CATALOG_MODEL, 'org-1')).toEqual({
        isFree: false,
        hasUserByokAvailable: true,
      });
      expect(mockGetAllowedDirectByokCatalogModelIds).toHaveBeenCalledWith('org-1', policy);
      expect(mockGetDirectByokCatalogModelIds).not.toHaveBeenCalled();
      expect(mockGetEffectiveModelDecision).toHaveBeenCalledWith(policy, CATALOG_MODEL);
    });
  });

  describe('organization Vercel AI Gateway key', () => {
    beforeEach(() => {
      mockGetModelUserByokProviders.mockResolvedValue(['vercel-ai-gateway']);
      mockGetEnabledByokProviders.mockResolvedValue([
        { providerId: 'vercel-ai-gateway', serveCatalogModels: false },
      ]);
      mockGetEffectiveModelDecision.mockResolvedValue({
        allowed: true,
        eligibleProviderRoutes: new Set(['groq', 'virtual']),
      });
    });

    async function eligibility() {
      return computeCloudAgentNextBalanceCheckEligibility({
        fromDb: fakeDb,
        user: fakeUser,
        modelId: PAID_MODEL,
        organizationId: 'org-1',
      });
    }

    it('counts the key when Vercel can honor the allowed providers', async () => {
      mockCanRouteToVercel.mockResolvedValue(true);

      expect(await eligibility()).toEqual({ isFree: false, hasUserByokAvailable: true });
      expect(mockResolveOrganizationMemberModelPolicy).toHaveBeenCalledWith({
        organizationId: 'org-1',
        kiloUserId: fakeUser.id,
        allowNonMember: true,
        fromDb: fakeDb,
      });
      expect(mockGetEffectiveModelDecision).toHaveBeenCalledWith(ORG_POLICY, PAID_MODEL);
      expect(mockCanRouteToVercel).toHaveBeenCalledWith(PAID_MODEL, { only: ['groq'] });
    });

    it('does not count the key when routing would fall through to a Kilo-paid route', async () => {
      mockCanRouteToVercel.mockResolvedValue(false);

      expect(await eligibility()).toEqual({ isFree: false, hasUserByokAvailable: false });
    });

    it('counts the key without a routing check when the organization allows every provider', async () => {
      mockGetEffectiveModelDecision.mockResolvedValue({
        allowed: true,
      });

      expect(await eligibility()).toEqual({ isFree: false, hasUserByokAvailable: true });
      expect(mockCanRouteToVercel).not.toHaveBeenCalled();
    });

    it('does not count the key when it does not serve the model', async () => {
      mockGetModelUserByokProviders.mockResolvedValue(['openrouter']);
      mockGetEnabledByokProviders.mockResolvedValue([
        { providerId: 'vercel-ai-gateway', serveCatalogModels: false },
      ]);

      expect(await eligibility()).toEqual({ isFree: false, hasUserByokAvailable: false });
    });

    it('does not count the key when organization policy denies the model', async () => {
      mockCanRouteToVercel.mockResolvedValue(true);
      mockGetEffectiveModelDecision.mockResolvedValue({
        allowed: false,
        denialSource: 'organization_provider',
      });

      expect(await eligibility()).toEqual({ isFree: false, hasUserByokAvailable: false });
      expect(mockCanRouteToVercel).not.toHaveBeenCalled();
    });

    it('does not count the key for a virtual-only provider allow-list', async () => {
      mockCanRouteToVercel.mockResolvedValue(true);
      mockGetEffectiveModelDecision.mockResolvedValue({
        allowed: true,
        eligibleProviderRoutes: new Set(['virtual']),
      });

      expect(await eligibility()).toEqual({ isFree: false, hasUserByokAvailable: false });
      expect(mockCanRouteToVercel).not.toHaveBeenCalled();
    });
  });

  describe('organization OpenRouter key', () => {
    beforeEach(() => {
      mockGetModelUserByokProviders.mockResolvedValue(['openrouter']);
      mockGetEnabledByokProviders.mockResolvedValue([
        { providerId: 'openrouter', serveCatalogModels: false },
      ]);
    });

    async function eligibility() {
      return computeCloudAgentNextBalanceCheckEligibility({
        fromDb: fakeDb,
        user: fakeUser,
        modelId: PAID_MODEL,
        organizationId: 'org-1',
      });
    }

    it('counts the key when providers are unrestricted', async () => {
      expect(await eligibility()).toEqual({ isFree: false, hasUserByokAvailable: true });
    });

    it('does not count the key when organization policy denies the model', async () => {
      mockGetEffectiveModelDecision.mockResolvedValue({
        allowed: false,
        denialSource: 'organization_provider',
      });

      expect(await eligibility()).toEqual({ isFree: false, hasUserByokAvailable: false });
    });

    it('does not count the key for a virtual-only provider allow-list', async () => {
      mockGetEffectiveModelDecision.mockResolvedValue({
        allowed: true,
        eligibleProviderRoutes: new Set(['virtual']),
      });

      expect(await eligibility()).toEqual({ isFree: false, hasUserByokAvailable: false });
    });
  });

  describe('organization provider key sent through Vercel', () => {
    beforeEach(() => {
      mockGetModelUserByokProviders.mockResolvedValue(['bedrock']);
      mockGetEnabledByokProviders.mockResolvedValue([
        { providerId: 'bedrock', serveCatalogModels: false },
      ]);
    });

    async function eligibility() {
      return computeCloudAgentNextBalanceCheckEligibility({
        fromDb: fakeDb,
        user: fakeUser,
        modelId: PAID_MODEL,
        organizationId: 'org-1',
      });
    }

    it('counts a key the provider allow-list admits', async () => {
      mockGetEffectiveModelDecision.mockResolvedValue({
        allowed: true,
        eligibleProviderRoutes: new Set(['amazon-bedrock']),
      });

      expect(await eligibility()).toEqual({ isFree: false, hasUserByokAvailable: true });
    });

    it('does not count a key outside the provider allow-list', async () => {
      mockGetEffectiveModelDecision.mockResolvedValue({
        allowed: true,
        eligibleProviderRoutes: new Set(['anthropic']),
      });

      expect(await eligibility()).toEqual({ isFree: false, hasUserByokAvailable: false });
    });

    it('does not count a key when no allowed provider serves the model', async () => {
      mockGetEffectiveModelDecision.mockResolvedValue({
        allowed: false,
        denialSource: 'organization_provider',
      });

      expect(await eligibility()).toEqual({ isFree: false, hasUserByokAvailable: false });
    });
  });

  it('reads enabled BYOK providers once per eligibility evaluation', async () => {
    mockGetModelUserByokProviders.mockResolvedValue(['openrouter']);
    mockGetEnabledByokProviders.mockResolvedValue([
      { providerId: 'openrouter', serveCatalogModels: false },
    ]);

    expect(
      await computeCloudAgentNextBalanceCheckEligibility({
        fromDb: fakeDb,
        user: fakeUser,
        modelId: PAID_MODEL,
      })
    ).toEqual({ isFree: false, hasUserByokAvailable: true });
    expect(mockGetEnabledByokProviders).toHaveBeenCalledTimes(1);
    expect(mockGetUserByokProviderIds).not.toHaveBeenCalled();
    expect(mockGetOrganizationByokProviderIds).not.toHaveBeenCalled();
  });

  it('skips the direct BYOK lookup when an enabled user BYOK key serves the model', async () => {
    mockGetModelUserByokProviders.mockResolvedValue(['anthropic']);
    mockGetEnabledByokProviders.mockResolvedValue([
      { providerId: 'anthropic', serveCatalogModels: false },
    ]);
    mockGetDirectByokModel.mockRejectedValue(new Error('direct BYOK lookup failed'));

    expect(
      await computeCloudAgentNextBalanceCheckEligibility({
        fromDb: fakeDb,
        user: fakeUser,
        modelId: PAID_MODEL,
      })
    ).toEqual({ isFree: false, hasUserByokAvailable: true });
    expect(mockGetDirectByokModel).not.toHaveBeenCalled();
  });

  it('runs independent owner lookups concurrently when the owner has enabled BYOK keys', async () => {
    const pending: Array<() => void> = [];
    mockGetEnabledByokProviders.mockResolvedValue([
      { providerId: 'anthropic', serveCatalogModels: false },
    ]);
    mockGetModelUserByokProviders.mockImplementation(
      () => new Promise(resolve => pending.push(() => resolve([])))
    );
    mockResolveOrganizationMemberModelPolicy.mockImplementation(
      () => new Promise(resolve => pending.push(() => resolve(ORG_POLICY)))
    );
    mockGetOpenAiChatGptStoredConnection.mockImplementation(
      () => new Promise(resolve => pending.push(() => resolve(null)))
    );
    mockResolveClaudeBillingModel.mockImplementation(
      () => new Promise(resolve => pending.push(() => resolve(null)))
    );

    const batch = computeCloudAgentNextBalanceCheckEligibility({
      fromDb: fakeDb,
      user: fakeUser,
      modelId: 'openai/gpt-5',
      organizationId: 'org-1',
    });
    await new Promise(resolve => setImmediate(resolve));

    expect(pending).toHaveLength(4);
    pending.forEach(resolve => resolve());
    await expect(batch).resolves.toEqual({ isFree: false, hasUserByokAvailable: false });
  });

  it('starts ChatGPT and Claude lookups before enabled BYOK keys resolve', async () => {
    const enabledKeys = Promise.withResolvers<unknown[]>();
    mockGetEnabledByokProviders.mockReturnValueOnce(enabledKeys.promise);
    mockGetOpenAiChatGptStoredConnection.mockResolvedValue(null);
    mockResolveClaudeBillingModel.mockResolvedValue(null);

    const batch = computeCloudAgentNextBalanceCheckEligibility({
      fromDb: fakeDb,
      user: fakeUser,
      modelId: 'openai/gpt-5',
    });
    await new Promise(resolve => setImmediate(resolve));

    expect(mockGetEnabledByokProviders).toHaveBeenCalledTimes(1);
    expect(mockGetOpenAiChatGptStoredConnection).toHaveBeenCalled();
    expect(mockResolveClaudeBillingModel).toHaveBeenCalled();

    enabledKeys.resolve([]);
    await expect(batch).resolves.toEqual({ isFree: false, hasUserByokAvailable: false });
  });

  it('runs ChatGPT and Claude lookups concurrently when the owner has no enabled keys', async () => {
    const pending: Array<() => void> = [];
    mockGetOpenAiChatGptStoredConnection.mockImplementation(
      () => new Promise(resolve => pending.push(() => resolve(null)))
    );
    mockResolveClaudeBillingModel.mockImplementation(
      () => new Promise(resolve => pending.push(() => resolve(null)))
    );

    const batch = computeCloudAgentNextBalanceCheckEligibility({
      fromDb: fakeDb,
      user: fakeUser,
      modelId: 'openai/gpt-5',
    });
    await new Promise(resolve => setImmediate(resolve));

    expect(pending).toHaveLength(2);
    pending.forEach(resolve => resolve());
    await expect(batch).resolves.toEqual({ isFree: false, hasUserByokAvailable: false });
  });
});

describe('computeCloudAgentNextBalanceCheckEligibilities', () => {
  it('short-circuits free models without owner-level lookups', async () => {
    mockIsFreeModel.mockResolvedValue(true);

    const result = await computeCloudAgentNextBalanceCheckEligibilities({
      fromDb: fakeDb,
      user: fakeUser,
      modelIds: ['kilo/free-a', 'kilo/free-b', 'kilo/free-a'],
    });

    expect(result).toEqual([
      { isFree: true, hasUserByokAvailable: false },
      { isFree: true, hasUserByokAvailable: false },
      { isFree: true, hasUserByokAvailable: false },
    ]);
    expect(mockIsFreeModel).toHaveBeenCalledTimes(2);
    expect(mockGetEnabledByokProviders).not.toHaveBeenCalled();
    expect(mockGetUserByokProviderIds).not.toHaveBeenCalled();
    expect(mockGetOpenAiChatGptStoredConnection).not.toHaveBeenCalled();
    expect(mockGetClaudeBillingConnection).not.toHaveBeenCalled();
  });

  it('deduplicates models and shares owner-level lookups across paid models', async () => {
    mockGetModelUserByokProviders.mockResolvedValue([]);
    mockGetDirectByokModel.mockResolvedValue({
      provider: { id: 'opencode-go' },
      model: { id: 'm' },
    });
    mockGetEnabledByokProviders.mockResolvedValue([
      { providerId: 'opencode-go', serveCatalogModels: false },
    ]);
    mockSupportsCatalogMode.mockReturnValue(true);

    const result = await computeCloudAgentNextBalanceCheckEligibilities({
      fromDb: fakeDb,
      user: fakeUser,
      modelIds: ['opencode-go/a', 'opencode-go/b', 'opencode-go/a'],
    });

    expect(result).toEqual([
      { isFree: false, hasUserByokAvailable: true },
      { isFree: false, hasUserByokAvailable: true },
      { isFree: false, hasUserByokAvailable: true },
    ]);
    expect(mockGetUserByokProviderIds).not.toHaveBeenCalled();
    expect(mockGetEnabledByokProviders).toHaveBeenCalledTimes(1);
    expect(mockGetModelUserByokProviders).toHaveBeenCalledTimes(2);
  });

  it('evaluates distinct paid models concurrently', async () => {
    const pending: Array<() => void> = [];
    mockGetEnabledByokProviders.mockResolvedValue([
      { providerId: 'anthropic', serveCatalogModels: false },
    ]);
    mockGetModelUserByokProviders.mockImplementation(
      () =>
        new Promise(resolve => {
          pending.push(() => resolve([]));
        })
    );

    const batch = computeCloudAgentNextBalanceCheckEligibilities({
      fromDb: fakeDb,
      user: fakeUser,
      modelIds: [PAID_MODEL, 'anthropic/claude-opus-4'],
    });
    await new Promise(resolve => setImmediate(resolve));

    expect(mockGetModelUserByokProviders).toHaveBeenCalledTimes(2);
    pending.forEach(resolve => resolve());
    await expect(batch).resolves.toEqual([
      { isFree: false, hasUserByokAvailable: false },
      { isFree: false, hasUserByokAvailable: false },
    ]);
  });

  it('reads the ChatGPT partner key once across distinct OpenAI models', async () => {
    mockGetOpenAiChatGptStoredConnection.mockResolvedValue(CONNECTED_CHATGPT);

    const result = await computeCloudAgentNextBalanceCheckEligibilities({
      fromDb: fakeDb,
      user: fakeUser,
      modelIds: ['openai/gpt-5', 'openai/gpt-5-mini'],
    });

    expect(result).toEqual([
      { isFree: false, hasUserByokAvailable: true },
      { isFree: false, hasUserByokAvailable: true },
    ]);
    expect(mockReadOpenAiChatGptPartnerKey).toHaveBeenCalledTimes(1);
    expect(mockIsOpenAiModelServed).toHaveBeenCalledTimes(2);
  });

  it('loads the organization Claude connection once across distinct models', async () => {
    mockResolveClaudeBillingModel.mockResolvedValue('claude');
    mockGetClaudeBillingConnection.mockResolvedValue(
      granted({ status: 'connected', created_by: 'connector' })
    );
    mockResolveConnectionConnector.mockResolvedValue({ kind: 'present' });

    const result = await computeCloudAgentNextBalanceCheckEligibilities({
      fromDb: fakeDb,
      user: fakeUser,
      organizationId: 'org-1',
      modelIds: ['anthropic/claude-sonnet-4', 'anthropic/claude-opus-4'],
    });

    expect(result).toEqual([
      { isFree: false, hasUserByokAvailable: true },
      { isFree: false, hasUserByokAvailable: true },
    ]);
    expect(mockResolveClaudeBillingModel).toHaveBeenCalledTimes(2);
    expect(mockGetClaudeBillingConnection).toHaveBeenCalledTimes(1);
    expect(mockResolveConnectionConnector).toHaveBeenCalledTimes(1);
  });
});
