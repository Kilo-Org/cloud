const mockDbSelect = jest.fn();

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { select: (...args: unknown[]) => mockDbSelect(...args) },
}));

const mockIsFreeModel = jest.fn();

jest.mock('@kilocode/web-shared/lib/ai-gateway/is-free-model', () => ({
  isFreeModel: (...args: unknown[]) => mockIsFreeModel(...args),
}));

const mockGetModelUserByokProviders = jest.fn();
const mockGetUserByokProviderIds = jest.fn();
const mockGetOrganizationByokProviderIds = jest.fn();
const mockGetEnabledByokProviders = jest.fn();

jest.mock('@kilocode/web-shared/lib/ai-gateway/byok', () => ({
  getModelUserByokProviders: (...args: unknown[]) => mockGetModelUserByokProviders(...args),
  getUserByokProviderIds: (...args: unknown[]) => mockGetUserByokProviderIds(...args),
  getOrganizationByokProviderIds: (...args: unknown[]) =>
    mockGetOrganizationByokProviderIds(...args),
  getEnabledByokProviders: (...args: unknown[]) => mockGetEnabledByokProviders(...args),
}));

const mockHasEnabledUserByokForModel = jest.fn();

jest.mock('@kilocode/web-shared/lib/ai-gateway/byok/availability', () => ({
  hasEnabledUserByokForModel: (...args: unknown[]) => mockHasEnabledUserByokForModel(...args),
}));

const mockIsCustomLlm = jest.fn();

jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog', () => ({
  isCustomLlm: (...args: unknown[]) => mockIsCustomLlm(...args),
}));

const mockGetDirectByokModel = jest.fn();
const mockSupportsCatalogMode = jest.fn();
const mockGetDirectByokCatalogModelIds = jest.fn();
const mockGetAllowedDirectByokCatalogModelIds = jest.fn();

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/direct-byok', () => ({
  getDirectByokModel: (...args: unknown[]) => mockGetDirectByokModel(...args),
  findDirectByokProvider: (providerId: string) => ({ id: providerId }),
  getByokPrivateProviders: () => [],
  supportsCatalogMode: (...args: unknown[]) => mockSupportsCatalogMode(...args),
  servesModelInCatalogMode: () => false,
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

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/vercel', () => ({
  canRouteToVercel: (...args: unknown[]) => mockCanRouteToVercel(...args),
}));

const mockResolveOrganizationMemberModelPolicy = jest.fn();
const mockGetEffectiveModelDecision = jest.fn();

jest.mock(
  '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server',
  () => ({
    resolveOrganizationMemberModelPolicy: (...args: unknown[]) =>
      mockResolveOrganizationMemberModelPolicy(...args),
    getEffectiveModelDecision: (...args: unknown[]) => mockGetEffectiveModelDecision(...args),
  })
);

const mockGetOpenAiChatGptStoredConnection = jest.fn();
const mockOpenAiChatGptConnectorGone = jest.fn();

jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing', () => ({
  getOpenAiChatGptCandidateModel: async () => false,
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/connector', () => ({
  openAiChatGptConnectorGone: (...args: unknown[]) => mockOpenAiChatGptConnectorGone(...args),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store', () => ({
  getOpenAiChatGptStoredConnection: (...args: unknown[]) =>
    mockGetOpenAiChatGptStoredConnection(...args),
  openAiChatGptOwnerKey: (owner: unknown) => JSON.stringify(owner),
  openAiChatGptSharedServicesOwner: (organizationId: string) => ({
    scope: 'shared_services',
    organizationId,
  }),
}));

const mockResolveClaudeBillingModel = jest.fn();
const mockGetClaudeBillingConnection = jest.fn();

jest.mock('@kilocode/web-shared/lib/ai-gateway/claude-billing/routing', () => ({
  resolveClaudeBillingModel: (...args: unknown[]) => mockResolveClaudeBillingModel(...args),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/claude-billing/store', () => ({
  getGrantedClaudeBillingConnection: (...args: unknown[]) =>
    mockGetClaudeBillingConnection(...args),
  claudeBillingEffectiveConnection: (granted: { connection: unknown }) => granted.connection,
}));

const mockResolveConnectionConnector = jest.fn();

jest.mock('@kilocode/web-shared/lib/ai-gateway/connector', () => ({
  resolveConnectionConnector: (...args: unknown[]) => mockResolveConnectionConnector(...args),
}));

const mockAccountBalanceMicrodollars = jest.fn();
const mockFindOrganizationMemberBalanceRow = jest.fn();
const mockOrganizationMemberBalance = jest.fn();

jest.mock('@kilocode/worker-utils/account-access', () => ({
  accountBalanceMicrodollars: (...args: unknown[]) => mockAccountBalanceMicrodollars(...args),
  findOrganizationMemberBalanceRow: (...args: unknown[]) =>
    mockFindOrganizationMemberBalanceRow(...args),
  organizationMemberBalance: (...args: unknown[]) => mockOrganizationMemberBalance(...args),
}));

const mockProcessLocalExpirations = jest.fn();
const mockProcessOrganizationExpirations = jest.fn();

jest.mock('@kilocode/web-shared/lib/creditExpiration', () => ({
  processLocalExpirations: (...args: unknown[]) => mockProcessLocalExpirations(...args),
  processOrganizationExpirations: (...args: unknown[]) =>
    mockProcessOrganizationExpirations(...args),
}));

import { resolveCodeReviewDispatchBilling } from './dispatch-billing';

const ORG_OWNER = { type: 'org' as const, id: 'org-1', userId: 'user-1' };
const USER_OWNER = { type: 'user' as const, id: 'user-1', userId: 'user-1' };

function mockDbRows(rows: unknown[]) {
  mockDbSelect.mockReturnValueOnce({
    from: () => ({
      where: () => ({ limit: () => Promise.resolve(rows) }),
    }),
  });
}

beforeEach(() => {
  jest.resetAllMocks();
  mockIsFreeModel.mockResolvedValue(false);
  mockGetModelUserByokProviders.mockResolvedValue([]);
  mockGetUserByokProviderIds.mockResolvedValue([]);
  mockGetOrganizationByokProviderIds.mockResolvedValue([]);
  mockGetEnabledByokProviders.mockResolvedValue([]);
  mockHasEnabledUserByokForModel.mockResolvedValue(false);
  mockIsCustomLlm.mockResolvedValue(false);
  mockGetDirectByokModel.mockResolvedValue(null);
  mockSupportsCatalogMode.mockReturnValue(false);
  mockGetDirectByokCatalogModelIds.mockResolvedValue(new Set());
  mockGetAllowedDirectByokCatalogModelIds.mockResolvedValue(new Set());
  mockCanRouteToVercel.mockResolvedValue(false);
  mockResolveOrganizationMemberModelPolicy.mockResolvedValue({ policyRevision: 1 });
  mockGetEffectiveModelDecision.mockResolvedValue({ allowed: true });
  mockGetOpenAiChatGptStoredConnection.mockResolvedValue(null);
  mockOpenAiChatGptConnectorGone.mockResolvedValue(false);
  mockResolveClaudeBillingModel.mockResolvedValue(undefined);
  mockGetClaudeBillingConnection.mockResolvedValue(null);
  mockResolveConnectionConnector.mockResolvedValue({ kind: 'unrecorded' });
  mockAccountBalanceMicrodollars.mockReturnValue(0);
  mockFindOrganizationMemberBalanceRow.mockResolvedValue(null);
  mockOrganizationMemberBalance.mockReturnValue({
    balanceMicrodollars: 0,
    limitedByUserAllowance: false,
  });
  mockProcessLocalExpirations.mockResolvedValue({
    microdollars_used: 0,
    total_microdollars_acquired: 0,
    next_credit_expiration_at: null,
  });
  mockProcessOrganizationExpirations.mockResolvedValue({
    microdollars_used: 0,
    total_microdollars_acquired: 0,
    next_credit_expiration_at: null,
  });
});

describe('resolveCodeReviewDispatchBilling', () => {
  it('shares owner lookups and evaluates distinct models concurrently', async () => {
    const pending: Array<() => void> = [];
    mockGetOrganizationByokProviderIds.mockResolvedValue(['local']);
    mockGetModelUserByokProviders.mockImplementation(
      () =>
        new Promise(resolve => {
          pending.push(() => resolve([]));
        })
    );
    mockGetDirectByokModel.mockResolvedValue({ provider: { id: 'local' }, model: { id: 'm' } });
    mockGetEnabledByokProviders.mockResolvedValue([
      { providerId: 'local', serveCatalogModels: false },
    ]);

    const billing = resolveCodeReviewDispatchBilling({
      owner: ORG_OWNER,
      models: ['model-a', 'model-b'],
    });
    await new Promise(resolve => setImmediate(resolve));

    expect(mockGetModelUserByokProviders).toHaveBeenCalledTimes(2);
    pending.forEach(resolve => resolve());
    await expect(billing).resolves.toEqual({ skipBalanceCheck: true, reason: 'byok' });
    expect(mockGetOrganizationByokProviderIds).toHaveBeenCalledTimes(1);
    expect(mockGetEnabledByokProviders).toHaveBeenCalledTimes(1);
  });

  it('prefers a Claude reconnect requirement over free models and balance checks', async () => {
    mockDbSelect.mockImplementation(() => {
      throw new Error('balance lookup must not run');
    });
    mockIsFreeModel.mockImplementation(async (modelId: string) => modelId === 'kilo/free');
    mockGetOrganizationByokProviderIds.mockResolvedValue(['anthropic']);
    mockResolveClaudeBillingModel.mockImplementation(async (modelId: string) =>
      modelId === 'anthropic/claude-sonnet-4' ? 'claude' : undefined
    );
    mockGetClaudeBillingConnection.mockResolvedValue({
      connection: { status: 'connected', created_by: 'connector' },
    });
    mockResolveConnectionConnector.mockResolvedValue({ kind: 'gone' });

    await expect(
      resolveCodeReviewDispatchBilling({
        owner: ORG_OWNER,
        models: ['kilo/free', 'anthropic/claude-sonnet-4'],
      })
    ).resolves.toEqual({ skipBalanceCheck: false, reconnectRequired: true });
    expect(mockDbSelect).not.toHaveBeenCalled();
  });

  it('falls back to the paying account balance for a billable model', async () => {
    mockGetUserByokProviderIds.mockResolvedValue([]);
    mockDbRows([
      {
        total_microdollars_acquired: 500_000,
        microdollars_used: 0,
        next_credit_expiration_at: null,
      },
    ]);
    mockDbRows([
      {
        total_microdollars_acquired: 1_500_000,
        microdollars_used: 0,
        next_credit_expiration_at: null,
      },
    ]);
    mockAccountBalanceMicrodollars.mockReturnValueOnce(500_000).mockReturnValueOnce(1_500_000);

    await expect(
      resolveCodeReviewDispatchBilling({ owner: USER_OWNER, models: ['anthropic/claude-sonnet-4'] })
    ).resolves.toEqual({
      skipBalanceCheck: false,
      reconnectRequired: false,
      canAfford: false,
      balanceMicrodollars: 500_000,
    });
    await expect(
      resolveCodeReviewDispatchBilling({ owner: USER_OWNER, models: ['anthropic/claude-sonnet-4'] })
    ).resolves.toEqual({
      skipBalanceCheck: false,
      reconnectRequired: false,
      canAfford: true,
      balanceMicrodollars: 1_500_000,
    });
    expect(mockDbSelect).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        total_microdollars_acquired: expect.anything(),
        microdollars_used: expect.anything(),
        next_credit_expiration_at: expect.anything(),
      })
    );
    expect(Object.keys(mockDbSelect.mock.calls[0][0])).toEqual([
      'total_microdollars_acquired',
      'microdollars_used',
      'next_credit_expiration_at',
    ]);
  });

  it('processes due local credit expirations from the narrow user projection', async () => {
    mockDbRows([
      {
        total_microdollars_acquired: 2_000_000,
        microdollars_used: 500_000,
        next_credit_expiration_at: '2020-01-01T00:00:00.000Z',
      },
    ]);
    mockProcessLocalExpirations.mockResolvedValue({
      total_microdollars_acquired: 1_000_000,
      microdollars_used: 500_000,
      next_credit_expiration_at: null,
    });
    mockAccountBalanceMicrodollars.mockImplementation(
      (account: { total_microdollars_acquired: number; microdollars_used: number }) =>
        account.total_microdollars_acquired - account.microdollars_used
    );

    await expect(
      resolveCodeReviewDispatchBilling({ owner: USER_OWNER, models: ['anthropic/claude-sonnet-4'] })
    ).resolves.toEqual({
      skipBalanceCheck: false,
      reconnectRequired: false,
      canAfford: false,
      balanceMicrodollars: 500_000,
    });
    expect(mockProcessLocalExpirations).toHaveBeenCalledWith('user-1', expect.any(Date));
  });

  it('reads organization sponsorship and balance from one member balance query', async () => {
    mockDbSelect.mockImplementation(() => {
      throw new Error('organization billing must not issue separate owner/settings queries');
    });
    mockFindOrganizationMemberBalanceRow.mockResolvedValue({
      settings: {},
      next_credit_expiration_at: null,
      total_microdollars_acquired: 2_000_000,
      microdollars_used: 500_000,
    });
    mockOrganizationMemberBalance.mockReturnValue({
      balanceMicrodollars: 1_500_000,
      limitedByUserAllowance: false,
    });

    await expect(
      resolveCodeReviewDispatchBilling({ owner: ORG_OWNER, models: ['anthropic/claude-sonnet-4'] })
    ).resolves.toEqual({
      skipBalanceCheck: false,
      reconnectRequired: false,
      canAfford: true,
      balanceMicrodollars: 1_500_000,
    });
    expect(mockFindOrganizationMemberBalanceRow).toHaveBeenCalledTimes(1);
    expect(mockFindOrganizationMemberBalanceRow).toHaveBeenCalledWith(
      expect.anything(),
      'org-1',
      'user-1',
      'daily'
    );
    expect(mockDbSelect).not.toHaveBeenCalled();
  });

  it('short-circuits sponsored organizations from the member balance settings', async () => {
    mockDbSelect.mockImplementation(() => {
      throw new Error('sponsored organization must not issue separate queries');
    });
    mockFindOrganizationMemberBalanceRow.mockResolvedValue({
      settings: { oss_sponsorship_tier: 'oss' },
      next_credit_expiration_at: '2020-01-01T00:00:00.000Z',
    });

    await expect(
      resolveCodeReviewDispatchBilling({ owner: ORG_OWNER, models: ['anthropic/claude-sonnet-4'] })
    ).resolves.toEqual({ skipBalanceCheck: true, reason: 'sponsored_organization' });
    expect(mockProcessOrganizationExpirations).not.toHaveBeenCalled();
    expect(mockDbSelect).not.toHaveBeenCalled();
  });

  it('falls back to settings for sponsorship when the member row is missing', async () => {
    mockFindOrganizationMemberBalanceRow.mockResolvedValue(null);
    mockDbRows([{ settings: { oss_sponsorship_tier: 'oss' } }]);

    await expect(
      resolveCodeReviewDispatchBilling({ owner: ORG_OWNER, models: ['anthropic/claude-sonnet-4'] })
    ).resolves.toEqual({ skipBalanceCheck: true, reason: 'sponsored_organization' });
    expect(mockDbSelect).toHaveBeenCalledTimes(1);
    expect(mockProcessOrganizationExpirations).not.toHaveBeenCalled();
  });
});
