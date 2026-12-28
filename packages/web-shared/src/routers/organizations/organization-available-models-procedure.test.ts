import { beforeEach, describe, expect, it } from '@jest/globals';
import type { CustomRouterDefinition } from '@kilocode/auto-routing-contracts';
import type {
  OpenRouterCatalogModel,
  OpenRouterModelsResponse,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import type * as Zod from 'zod';
import { loadAvailableModelsForOrganization } from './organization-available-models-procedure';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => {
  const z = jest.requireActual<typeof Zod>('zod');
  const chain: Record<string, () => unknown> = {};
  chain.meta = () => chain;
  chain.input = () => chain;
  chain.output = () => chain;
  chain.query = () => chain;
  return {
    OrganizationIdInputSchema: z.object({ organizationId: z.string() }),
    organizationMemberProcedure: chain,
  };
});
jest.mock('@kilocode/web-shared/lib/organizations/organization-models', () => ({
  getAvailableModelsForOrganization: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-routers', () => ({
  listUsableCustomRouters: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-routing-models', () => ({
  addCustomRouterModels: (models: OpenRouterCatalogModel[], routers: CustomRouterDefinition[]) =>
    models.concat(
      routers.map(router => ({
        ...models[0],
        id: `router/${router.slug}`,
        name: router.slug,
      }))
    ),
}));

const mockGetAvailableModels = jest.requireMock<{
  getAvailableModelsForOrganization: jest.Mock;
}>('@kilocode/web-shared/lib/organizations/organization-models').getAvailableModelsForOrganization;
const mockListUsableCustomRouters = jest.requireMock<{
  listUsableCustomRouters: jest.Mock;
}>('@kilocode/web-shared/lib/ai-gateway/custom-routers').listUsableCustomRouters;
const mockCaptureException = jest.requireMock<{
  captureException: jest.Mock;
}>('@sentry/nextjs').captureException;

const catalogModel = (id: string): OpenRouterCatalogModel => ({
  id,
  name: id,
  created: 0,
  description: 'Fixture model',
  architecture: { input_modalities: ['text'], output_modalities: ['text'], tokenizer: 'fixture' },
  top_provider: { is_moderated: false },
  pricing: { prompt: '0.01', completion: '0.02' },
  context_length: 1000,
});

const router = (ownerType: 'org' | 'user', ownerId: string, slug: string): CustomRouterDefinition =>
  ({ ownerType, ownerId, slug }) as CustomRouterDefinition;

beforeEach(() => {
  jest.clearAllMocks();
});

describe('loadAvailableModelsForOrganization', () => {
  it('lists usable custom routers while the catalog load is pending', async () => {
    const catalog = Promise.withResolvers<OpenRouterModelsResponse>();
    mockGetAvailableModels.mockImplementationOnce(() => catalog.promise);
    mockListUsableCustomRouters.mockResolvedValueOnce([
      router('org', 'fixture-org', 'org-router'),
      router('user', 'fixture-user', 'user-router'),
      router('org', 'other-org', 'other-org-router'),
    ]);

    const response = loadAvailableModelsForOrganization({
      userId: 'fixture-user',
      organizationId: 'fixture-org',
      audience: 'member',
    });

    for (let i = 0; i < 20 && mockListUsableCustomRouters.mock.calls.length === 0; i++) {
      await Promise.resolve();
    }
    const startedBeforeCatalog = mockListUsableCustomRouters.mock.calls.length === 1;

    catalog.resolve({ data: [catalogModel('openai/gpt-5')] });
    const result = await response;

    expect(startedBeforeCatalog).toBe(true);
    expect(mockListUsableCustomRouters).toHaveBeenCalledWith({
      userId: 'fixture-user',
      organizationId: 'fixture-org',
    });
    expect(result.data.map(model => model.id)).toEqual(['openai/gpt-5', 'router/org-router']);
  });

  it('returns the catalog and reports the error when listing custom routers fails', async () => {
    const failure = new Error('custom routers unavailable');
    mockGetAvailableModels.mockResolvedValueOnce({ data: [catalogModel('openai/gpt-5')] });
    mockListUsableCustomRouters.mockRejectedValueOnce(failure);

    const result = await loadAvailableModelsForOrganization({
      userId: 'fixture-user',
      organizationId: 'fixture-org',
      audience: 'member',
    });

    expect(result.data.map(model => model.id)).toEqual(['openai/gpt-5']);
    expect(mockCaptureException).toHaveBeenCalledWith(failure, {
      tags: { endpoint: 'organizations/models' },
      extra: { action: 'listing_custom_routers', organizationId: 'fixture-org' },
    });
  });

  it('propagates a catalog load failure while handling the concurrent router failure', async () => {
    const catalogFailure = new Error('catalog unavailable');
    const routerFailure = new Error('custom routers unavailable');
    mockGetAvailableModels.mockRejectedValueOnce(catalogFailure);
    mockListUsableCustomRouters.mockRejectedValueOnce(routerFailure);

    await expect(
      loadAvailableModelsForOrganization({
        userId: 'fixture-user',
        organizationId: 'fixture-org',
        audience: 'member',
      })
    ).rejects.toBe(catalogFailure);

    expect(mockCaptureException).toHaveBeenCalledWith(routerFailure, {
      tags: { endpoint: 'organizations/models' },
      extra: { action: 'listing_custom_routers', organizationId: 'fixture-org' },
    });
  });
});
