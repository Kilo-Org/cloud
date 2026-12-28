import { beforeEach, describe, expect, test } from '@jest/globals';
import { tagPersonalByokAvailability } from '@kilocode/web-shared/lib/ai-gateway/handlers/personal-catalog';
import { getByokOnlyProvidersConfig } from '@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers-config';
import { buildEligibleCatalog } from './auto-routing-pool-validation';

jest.mock('@kilocode/web-shared/lib/ai-gateway/handlers/personal-catalog', () => ({
  tagPersonalByokAvailability: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers-config', () => ({
  getByokOnlyProvidersConfig: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog', () => ({
  isCustomLlm: async () => false,
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/openrouter', () => ({
  getEnhancedOpenRouterModels: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/direct-byok', () => ({
  getDirectByokModelsForUser: jest.fn(),
  getDirectByokOwnerSnapshot: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-models', () => ({
  getAvailableModelsForOrganization: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organizations', () => ({
  getOrganizationById: jest.fn(),
}));
const { getEnhancedOpenRouterModels } = jest.requireMock(
  '@kilocode/web-shared/lib/ai-gateway/providers/openrouter'
);
const { getDirectByokModelsForUser, getDirectByokOwnerSnapshot } = jest.requireMock(
  '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok'
);
const { getAvailableModelsForOrganization } = jest.requireMock(
  '@kilocode/web-shared/lib/organizations/organization-models'
);

const { getOrganizationById } = jest.requireMock(
  '@kilocode/web-shared/lib/organizations/organizations'
);

const mockedGetOrganization = jest.mocked(getOrganizationById);
const mockedGetEnhanced = jest.mocked(getEnhancedOpenRouterModels);
const mockedGetByokUser = jest.mocked(getDirectByokModelsForUser);
const mockedGetByokOrg = jest.mocked(getDirectByokOwnerSnapshot);
const mockedGetOrgModels = jest.mocked(getAvailableModelsForOrganization);
const mockedTagPersonalByok = jest.mocked(tagPersonalByokAvailability);
const mockedGetByokOnlyProvidersConfig = jest.mocked(getByokOnlyProvidersConfig);

function model(id: string) {
  return { id, name: id };
}

describe('buildEligibleCatalog', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockedGetByokUser.mockResolvedValue([]);
    mockedGetByokOrg.mockResolvedValue({ enabledKeys: [], models: [] });
    mockedGetByokOnlyProvidersConfig.mockResolvedValue({ rules: [] });
    mockedTagPersonalByok.mockImplementation(async (_userId, models) => models);
  });

  test('excludes virtual, direct BYOK-only, and custom LLM models', async () => {
    mockedGetEnhanced.mockResolvedValue({
      data: [
        model('anthropic/claude-sonnet-4'),
        model('kilo-auto/efficient'),
        model('openai-codex/gpt-5'),
        { ...model('acme/custom'), isCustomLlm: true },
        model('kilo/public-model'),
      ],
    });
    mockedGetByokUser.mockResolvedValue([model('openai-codex/gpt-5')]);

    const catalog = await buildEligibleCatalog({ userId: 'user-1', organizationId: null });

    expect(mockedGetByokUser).toHaveBeenCalledWith('user-1');
    expect(mockedTagPersonalByok).not.toHaveBeenCalled();
    expect([...catalog.byId.keys()]).toEqual(['anthropic/claude-sonnet-4', 'kilo/public-model']);
    expect([...catalog.byokOnlyIds]).toEqual(['openai-codex/gpt-5']);
    expect(catalog.organizationId).toBeNull();
  });

  test.each([false, true])(
    'admits a personal model with only BYOK provider routes when a usable key exists: %s',
    async hasUsableKey => {
      const restricted = { ...model('openai/gpt-5'), inference_provider_ids: ['openai'] };
      const managed = { ...model('openai/gpt-4o'), inference_provider_ids: ['openai', 'azure'] };
      mockedGetEnhanced.mockResolvedValue({ data: [restricted, managed] });
      mockedGetByokOnlyProvidersConfig.mockResolvedValue({
        rules: [{ includes: ['openai/gpt'], providers: ['openai'], includePaidEnterprise: true }],
      });
      mockedTagPersonalByok.mockImplementation(async (_userId, models) =>
        models.map(model => ({ ...model, hasUserByokAvailable: hasUsableKey }))
      );

      const catalog = await buildEligibleCatalog({ userId: 'user-1', organizationId: null });

      const eligibleIds = hasUsableKey ? [restricted.id, managed.id] : [managed.id];
      expect([...catalog.byId.keys()]).toEqual(eligibleIds);
      expect([...catalog.ownerCatalogIds]).toEqual(eligibleIds);
      expect([...catalog.managedIds]).toEqual([restricted.id, managed.id]);
      expect(catalog.byokOnlyIds.size).toBe(0);
      expect(mockedTagPersonalByok).toHaveBeenCalledWith('user-1', [
        expect.objectContaining(restricted),
      ]);
    }
  );

  test('resolves an organization against its own catalog while keeping managed ids', async () => {
    const enhanced = {
      data: [model('openai/gpt-4o'), model('anthropic/claude-sonnet-4')],
    };
    const organizationByok = {
      enabledKeys: [{ providerId: 'openai', serveCatalogModels: false }],
      models: [],
    };
    mockedGetEnhanced.mockResolvedValue(enhanced);
    mockedGetByokOrg.mockResolvedValue(organizationByok);
    mockedGetOrgModels.mockResolvedValue({ data: [model('anthropic/claude-sonnet-4')] });

    const catalog = await buildEligibleCatalog({ userId: 'user-1', organizationId: 'org-1' });

    expect(mockedGetByokOrg).toHaveBeenCalledWith({ type: 'organization', id: 'org-1' });
    expect(mockedGetByokUser).not.toHaveBeenCalled();
    expect(mockedTagPersonalByok).not.toHaveBeenCalled();
    expect(mockedGetOrgModels).toHaveBeenCalledWith('org-1', { type: 'defaultAccess' }, 'member', {
      countryCode: null,
      preloadedCatalog: enhanced,
      preloadedDirectByok: organizationByok,
    });
    expect([...catalog.byId.keys()]).toEqual(['anthropic/claude-sonnet-4']);
    expect([...catalog.managedIds]).toEqual(['openai/gpt-4o', 'anthropic/claude-sonnet-4']);
    expect([...catalog.ownerCatalogIds]).toEqual(['anthropic/claude-sonnet-4']);
    expect(catalog.organizationId).toBe('org-1');
  });

  test.each([
    ['deny', false],
    ['allow', true],
    [undefined, true],
  ])(
    'with data collection %s, admits a listed model that may train on prompts: %s',
    async (dataCollection, admitted) => {
      const training = {
        ...model('minimax/minimax-m3'),
        mayTrainOnYourPrompts: true,
        hasUserByokAvailable: true,
      };
      const other = model('anthropic/claude-sonnet-4');
      mockedGetOrganization.mockResolvedValue({ settings: { data_collection: dataCollection } });
      mockedGetEnhanced.mockResolvedValue({ data: [training, other] });
      mockedGetOrgModels.mockResolvedValue({ data: [training, other] });

      const catalog = await buildEligibleCatalog({ userId: 'user-1', organizationId: 'org-1' });

      expect(catalog.byId.has(training.id)).toBe(admitted);
      expect(catalog.dataCollectionDeniedIds.has(training.id)).toBe(!admitted);
      expect(catalog.byId.has(other.id)).toBe(true);
    }
  );

  test("excludes the organization's private provider models, which only its private providers serve", async () => {
    const privateModel = model('private-a1b2c3d4e5/acme/coder');
    mockedGetEnhanced.mockResolvedValue({ data: [model('anthropic/claude-sonnet-4')] });
    mockedGetOrgModels.mockResolvedValue({
      data: [model('anthropic/claude-sonnet-4'), privateModel],
    });
    // Direct BYOK model lists include the organization's private provider models.
    mockedGetByokOrg.mockResolvedValue({ enabledKeys: [], models: [privateModel] });

    const catalog = await buildEligibleCatalog({ userId: 'user-1', organizationId: 'org-1' });

    expect([...catalog.byId.keys()]).toEqual(['anthropic/claude-sonnet-4']);
    expect([...catalog.byokOnlyIds]).toEqual(['private-a1b2c3d4e5/acme/coder']);
  });
});
