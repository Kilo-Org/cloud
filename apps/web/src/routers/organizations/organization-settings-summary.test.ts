import { createCallerForUser } from '@/routers/test-utils';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { addUserToOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import type {
  OpenRouterCatalogModel,
  OpenRouterModelsResponse,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import { buildOpenRouterSnapshot as buildCatalogSnapshot } from '@/tests/helpers/openrouter-snapshot.helper';
import { type Organization, type User, organizations } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type * as ByokOnlyProvidersModule from '@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers';
import type * as ByokOnlyProvidersHelper from '@kilocode/web-shared/tests/helpers/byok-only-providers.helper';

jest.setTimeout(30_000);

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers-config', () => {
  const { resolveByokOnlyProviders } = jest.requireActual<typeof ByokOnlyProvidersModule>(
    '@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers'
  );
  const { TEST_BYOK_ONLY_PROVIDERS_CONFIG } = jest.requireActual<typeof ByokOnlyProvidersHelper>(
    '@kilocode/web-shared/tests/helpers/byok-only-providers.helper'
  );
  return {
    getByokOnlyProvidersConfig: async () => TEST_BYOK_ONLY_PROVIDERS_CONFIG,
    getByokOnlyProviders: async (modelId: string, isNonTrialEnterprise: boolean) =>
      resolveByokOnlyProviders(TEST_BYOK_ONLY_PROVIDERS_CONFIG, modelId, isNonTrialEnterprise),
  };
});

jest.mock('@kilocode/web-shared/lib/posthog-feature-flags', () => ({
  isReleaseToggleEnabled: jest.fn(async () => true),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/openrouter', () => {
  return {
    getEnhancedOpenRouterModels: jest.fn(),
    getOpenRouterTranscriptionModels: jest.fn(async () => ({ data: [] })),
    buildAutoModelCatalogEntry: jest.fn(model => ({
      id: model.id,
      name: model.name,
      created: 0,
      description: model.description,
      architecture: { input_modalities: ['text'], output_modalities: ['text'], tokenizer: 'test' },
      top_provider: { is_moderated: false },
      pricing: { prompt: '0', completion: '0' },
      context_length: 8192,
    })),
  };
});

jest.mock(
  '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server',
  () => {
    return {
      ...jest.requireActual(
        '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server'
      ),
      getProviderSlugsForModel: jest.fn(),
      getProviderSlugsForModels: jest.fn(),
    };
  }
);

jest.mock(
  '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-snapshot.server',
  () => {
    return {
      ...jest.requireActual(
        '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-snapshot.server'
      ),
      getModelsByProviderSnapshot: jest.fn(),
    };
  }
);

import { getEnhancedOpenRouterModels } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter';
import { getModelsByProviderSnapshot } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-snapshot.server';

const mockedGetEnhancedOpenRouterModels =
  getEnhancedOpenRouterModels as unknown as jest.MockedFunction<typeof getEnhancedOpenRouterModels>;
const mockedGetModelsByProviderSnapshot =
  getModelsByProviderSnapshot as unknown as jest.MockedFunction<typeof getModelsByProviderSnapshot>;

function makeCatalogModel(id: string, inferenceProviderIds: string[]): OpenRouterCatalogModel {
  return {
    id,
    name: id,
    created: 0,
    description: '',
    architecture: { input_modalities: [], output_modalities: [], tokenizer: 'test' },
    top_provider: { is_moderated: false },
    pricing: { prompt: '0', completion: '0' },
    context_length: 8192,
    inference_provider_ids: inferenceProviderIds,
  };
}

let owner: User;
let member: User;
let organization: Organization;

beforeAll(async () => {
  owner = await insertTestUser({
    google_user_email: 'summary-owner@example.com',
    google_user_name: 'Summary Owner',
    is_admin: false,
  });
  member = await insertTestUser({
    google_user_email: 'summary-member@example.com',
    google_user_name: 'Summary Member',
    is_admin: false,
  });
});

beforeEach(async () => {
  organization = await createTestOrganization('Summary Org', owner.id, 0, {}, false);
  await addUserToOrganization(organization.id, member.id, 'member');
  mockedGetEnhancedOpenRouterModels.mockReset();
  mockedGetEnhancedOpenRouterModels.mockResolvedValue({
    data: [
      makeCatalogModel('openai/gpt-4', ['openai']),
      makeCatalogModel('anthropic/claude-3-opus', ['anthropic']),
    ],
  } satisfies OpenRouterModelsResponse);
  mockedGetModelsByProviderSnapshot.mockReset();
  mockedGetModelsByProviderSnapshot.mockResolvedValue(
    buildCatalogSnapshot([
      { slug: 'openai', models: ['openai/gpt-4'] },
      { slug: 'anthropic', models: ['anthropic/claude-3-opus'] },
    ])
  );
});

afterEach(async () => {
  await db.delete(organizations).where(eq(organizations.id, organization.id));
});

describe('getProvidersAndModelsSummary procedure', () => {
  it('returns compact provider and model counts from the snapshot and member catalog', async () => {
    const caller = await createCallerForUser(member.id);

    const result = await caller.organizations.settings.getProvidersAndModelsSummary({
      organizationId: organization.id,
    });

    expect(result).toEqual({
      modelCount: 2,
      providers: [
        { slug: 'openai', displayName: 'openai', modelCount: 1 },
        { slug: 'anthropic', displayName: 'anthropic', modelCount: 1 },
      ],
      providersAvailable: true,
    });
  });

  it('degrades gracefully when the provider snapshot returns null', async () => {
    mockedGetModelsByProviderSnapshot.mockResolvedValueOnce(null);
    const caller = await createCallerForUser(member.id);

    const result = await caller.organizations.settings.getProvidersAndModelsSummary({
      organizationId: organization.id,
    });

    expect(result).toEqual({
      modelCount: 2,
      providers: [],
      providersAvailable: false,
    });
  });

  it('degrades gracefully when the provider snapshot rejects', async () => {
    mockedGetModelsByProviderSnapshot.mockRejectedValueOnce(new Error('snapshot unavailable'));
    const caller = await createCallerForUser(member.id);

    const result = await caller.organizations.settings.getProvidersAndModelsSummary({
      organizationId: organization.id,
    });

    expect(result).toEqual({
      modelCount: 2,
      providers: [],
      providersAvailable: false,
    });
  });

  it('rejects callers who are not organization members', async () => {
    const nonMember = await insertTestUser({
      google_user_email: 'summary-nonmember@example.com',
      google_user_name: 'Summary Nonmember',
      is_admin: false,
    });
    const caller = await createCallerForUser(nonMember.id);

    await expect(
      caller.organizations.settings.getProvidersAndModelsSummary({
        organizationId: organization.id,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });
});
