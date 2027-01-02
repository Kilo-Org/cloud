jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/openrouter', () => {
  return {
    ...jest.requireActual<object>('@kilocode/web-shared/lib/ai-gateway/providers/openrouter'),
    getEnhancedOpenRouterModels: jest.fn(),
  };
});

jest.mock(
  '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server',
  () => {
    return {
      getProviderSlugsForModel: jest.fn(),
    };
  }
);

jest.mock('@kilocode/web-shared/lib/model-stats/enkrypt', () => ({
  getEnkryptBenchmarks: jest.fn(async () => null),
  publishEnkryptModels: jest.fn((models: unknown[]) => models),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/direct-byok', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/ai-gateway/providers/direct-byok'),
  getDirectByokModels: jest.fn(async () => []),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-routing-models', () => {
  const actual = jest.requireActual<object>(
    '@kilocode/web-shared/lib/ai-gateway/auto-routing-models'
  );
  return {
    ...actual,
    addAutoRoutingModels: jest.fn(async (models: { id: string }[]) =>
      models.filter(model => model.id !== 'kilo-auto/free')
    ),
  };
});

jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-model/resolution', () => ({
  getAutoFreeCandidates: jest.fn(async () => []),
}));

import {
  MAX_CUSTOM_ROUTERS_PER_OWNER,
  customRouterModelId,
} from '@kilocode/auto-routing-contracts';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { createCallerForRouter } from '@/routers/router-test-caller';
import { modelPreferencesRouter } from './model-preferences-router';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  auto_routing_custom_routers,
  kilocode_users,
  organizations,
  user_model_preferences,
} from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { getEnhancedOpenRouterModels } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter';
import { getEnkryptBenchmarks } from '@kilocode/web-shared/lib/model-stats/enkrypt';
import { getAutoFreeCandidates } from '@kilocode/web-shared/lib/ai-gateway/auto-model/resolution';
import { addAutoRoutingModels } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-models';
import type { User } from '@kilocode/db/schema';
import type {
  OpenRouterCatalogModel,
  OpenRouterModelsResponse,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';

const testRouter = createTRPCRouter({ modelPreferences: modelPreferencesRouter });

const mockedGetEnhancedOpenRouterModels =
  getEnhancedOpenRouterModels as unknown as jest.MockedFunction<typeof getEnhancedOpenRouterModels>;
const mockedGetEnkryptBenchmarks = getEnkryptBenchmarks as unknown as jest.MockedFunction<
  typeof getEnkryptBenchmarks
>;
const mockedGetAutoFreeCandidates = getAutoFreeCandidates as unknown as jest.MockedFunction<
  typeof getAutoFreeCandidates
>;
const mockedAddAutoRoutingModels = addAutoRoutingModels as unknown as jest.MockedFunction<
  typeof addAutoRoutingModels
>;

function makeOpenRouterModel(id: string): OpenRouterCatalogModel {
  return {
    id,
    name: id,
    created: 0,
    description: '',
    architecture: {
      input_modalities: [],
      output_modalities: [],
      tokenizer: 'test',
    },
    top_provider: {
      is_moderated: false,
    },
    pricing: {
      prompt: '0',
      completion: '0',
    },
    context_length: 8192,
  };
}

let testUser: User;

describe('modelPreferences', () => {
  beforeAll(async () => {
    testUser = await insertTestUser({
      google_user_email: 'model-preferences-test@example.com',
      google_user_name: 'Model Preferences Test User',
    });
  });

  afterEach(async () => {
    await db.delete(user_model_preferences).where(eq(user_model_preferences.user_id, testUser.id));
  });

  describe('get', () => {
    it('returns empty preferences for a fresh user', async () => {
      const caller = await createCallerForRouter(testRouter, testUser.id);
      const result = await caller.modelPreferences.get({});
      expect(result).toEqual({ favorites: [], lastSelected: null });
    });

    it('skips building the organization catalog when preferences are empty', async () => {
      const organization = await createTestOrganization(
        'Model Preferences Empty Org',
        testUser.id,
        0
      );
      mockedGetEnhancedOpenRouterModels.mockClear();
      const caller = await createCallerForRouter(testRouter, testUser.id);

      const result = await caller.modelPreferences.get({ organizationId: organization.id });

      expect(result).toEqual({ favorites: [], lastSelected: null });
      expect(mockedGetEnhancedOpenRouterModels).not.toHaveBeenCalled();
    });

    it('returns persisted preferences after writes', async () => {
      const caller = await createCallerForRouter(testRouter, testUser.id);
      await caller.modelPreferences.setLastSelected({ model: 'anthropic/claude-3.5-sonnet' });
      await caller.modelPreferences.addFavorite({ model: 'openai/gpt-4o' });

      const result = await caller.modelPreferences.get({});
      expect(result.lastSelected).toEqual({ model: 'anthropic/claude-3.5-sonnet' });
      expect(result.favorites).toEqual(['openai/gpt-4o']);
    });
  });

  describe('setLastSelected', () => {
    it('upserts last selected model without variant', async () => {
      const caller = await createCallerForRouter(testRouter, testUser.id);
      await caller.modelPreferences.setLastSelected({ model: 'anthropic/claude-3.5-sonnet' });

      const row = await db.query.user_model_preferences.findFirst({
        where: eq(user_model_preferences.user_id, testUser.id),
      });
      expect(row?.last_selected).toEqual({ model: 'anthropic/claude-3.5-sonnet' });
    });

    it('upserts last selected model with variant', async () => {
      const caller = await createCallerForRouter(testRouter, testUser.id);
      await caller.modelPreferences.setLastSelected({
        model: 'anthropic/claude-3.5-sonnet',
        variant: 'thinking',
      });

      const row = await db.query.user_model_preferences.findFirst({
        where: eq(user_model_preferences.user_id, testUser.id),
      });
      expect(row?.last_selected).toEqual({
        model: 'anthropic/claude-3.5-sonnet',
        variant: 'thinking',
      });
    });

    it('clears last selected when given null', async () => {
      const caller = await createCallerForRouter(testRouter, testUser.id);
      await caller.modelPreferences.setLastSelected({ model: 'anthropic/claude-3.5-sonnet' });
      await caller.modelPreferences.clearLastSelected();

      const row = await db.query.user_model_preferences.findFirst({
        where: eq(user_model_preferences.user_id, testUser.id),
      });
      expect(row?.last_selected).toBeNull();
    });
  });

  describe('favorites', () => {
    it('adds a favorite', async () => {
      const caller = await createCallerForRouter(testRouter, testUser.id);
      await caller.modelPreferences.addFavorite({ model: 'openai/gpt-4o' });

      const row = await db.query.user_model_preferences.findFirst({
        where: eq(user_model_preferences.user_id, testUser.id),
      });
      expect(row?.favorites).toEqual(['openai/gpt-4o']);
    });

    it('does not duplicate when adding the same favorite twice', async () => {
      const caller = await createCallerForRouter(testRouter, testUser.id);
      await caller.modelPreferences.addFavorite({ model: 'openai/gpt-4o' });
      await caller.modelPreferences.addFavorite({ model: 'openai/gpt-4o' });

      const row = await db.query.user_model_preferences.findFirst({
        where: eq(user_model_preferences.user_id, testUser.id),
      });
      expect(row?.favorites).toEqual(['openai/gpt-4o']);
    });

    it('removes a favorite', async () => {
      const caller = await createCallerForRouter(testRouter, testUser.id);
      await caller.modelPreferences.addFavorite({ model: 'openai/gpt-4o' });
      await caller.modelPreferences.addFavorite({ model: 'anthropic/claude-3.5-sonnet' });
      await caller.modelPreferences.removeFavorite({ model: 'openai/gpt-4o' });

      const row = await db.query.user_model_preferences.findFirst({
        where: eq(user_model_preferences.user_id, testUser.id),
      });
      expect(row?.favorites).toEqual(['anthropic/claude-3.5-sonnet']);
    });

    it('is a no-op when removing a favorite that is not present', async () => {
      const caller = await createCallerForRouter(testRouter, testUser.id);
      await caller.modelPreferences.addFavorite({ model: 'openai/gpt-4o' });
      await caller.modelPreferences.removeFavorite({ model: 'anthropic/claude-3.5-sonnet' });

      const row = await db.query.user_model_preferences.findFirst({
        where: eq(user_model_preferences.user_id, testUser.id),
      });
      expect(row?.favorites).toEqual(['openai/gpt-4o']);
    });

    it('does not lose favorites on concurrent adds', async () => {
      const caller = await createCallerForRouter(testRouter, testUser.id);
      await caller.modelPreferences.addFavorite({ model: 'openai/gpt-4o' });
      await Promise.all([
        caller.modelPreferences.addFavorite({ model: 'anthropic/claude-3.5-sonnet' }),
        caller.modelPreferences.addFavorite({ model: 'openai/gpt-4o-mini' }),
      ]);

      const row = await db.query.user_model_preferences.findFirst({
        where: eq(user_model_preferences.user_id, testUser.id),
      });
      expect([...(row?.favorites ?? [])].sort()).toEqual([
        'anthropic/claude-3.5-sonnet',
        'openai/gpt-4o',
        'openai/gpt-4o-mini',
      ]);
    });

    it('replaces the full favorites set', async () => {
      const caller = await createCallerForRouter(testRouter, testUser.id);
      await caller.modelPreferences.addFavorite({ model: 'openai/gpt-4o' });
      await caller.modelPreferences.addFavorite({ model: 'anthropic/claude-3.5-sonnet' });
      await caller.modelPreferences.setFavorites({ models: ['openai/gpt-4o-mini'] });

      const row = await db.query.user_model_preferences.findFirst({
        where: eq(user_model_preferences.user_id, testUser.id),
      });
      expect(row?.favorites).toEqual(['openai/gpt-4o-mini']);
    });
  });

  describe('org filtering', () => {
    it('rejects an organization the user is not a member of', async () => {
      const caller = await createCallerForRouter(testRouter, testUser.id);
      await expect(
        caller.modelPreferences.get({
          organizationId: '00000000-0000-0000-0000-000000000000',
        })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    });

    it('drops favorites that are not available in the given org', async () => {
      mockedGetEnhancedOpenRouterModels.mockClear();
      mockedGetEnkryptBenchmarks.mockClear();
      mockedGetEnhancedOpenRouterModels.mockResolvedValue({
        data: [makeOpenRouterModel('anthropic/claude-3.5-sonnet')],
      } satisfies OpenRouterModelsResponse);
      const organization = await createTestOrganization('Model Preferences Org', testUser.id, 0);

      const caller = await createCallerForRouter(testRouter, testUser.id);
      await caller.modelPreferences.addFavorite({ model: 'openai/gpt-4o' });
      await caller.modelPreferences.addFavorite({ model: 'anthropic/claude-3.5-sonnet' });
      await caller.modelPreferences.setLastSelected({ model: 'openai/gpt-4o' });

      const result = await caller.modelPreferences.get({ organizationId: organization.id });
      expect(result.favorites).toEqual(['anthropic/claude-3.5-sonnet']);
      expect(result.lastSelected).toBeNull();
      expect(mockedGetEnhancedOpenRouterModels).toHaveBeenCalledWith(
        expect.objectContaining({ fromDb: db, includeEnkrypt: false })
      );
      expect(mockedGetEnkryptBenchmarks).not.toHaveBeenCalled();
    });

    it('skips building the organization catalog when only custom routers are saved', async () => {
      mockedGetEnhancedOpenRouterModels.mockClear();
      mockedGetEnkryptBenchmarks.mockClear();
      const organization = await createTestOrganization(
        'Model Preferences Router Only Org',
        testUser.id,
        0
      );
      const slug = 'only-router';
      await db.insert(auto_routing_custom_routers).values({
        owned_by_organization_id: organization.id,
        created_by_user_id: testUser.id,
        slug,
        name: 'Only Router',
        base_router: 'efficient',
        mode: 'cost_per_accuracy',
        entries: [{ kind: 'gateway', model: 'anthropic/claude-3.5-sonnet' }],
        default_entry_key: 'gateway:anthropic/claude-3.5-sonnet',
      });
      const customModelId = customRouterModelId('org', slug);
      const caller = await createCallerForRouter(testRouter, testUser.id);
      await caller.modelPreferences.addFavorite({ model: customModelId });

      const result = await caller.modelPreferences.get({ organizationId: organization.id });

      expect(result.favorites).toEqual([customModelId]);
      expect(mockedGetEnhancedOpenRouterModels).not.toHaveBeenCalled();
      expect(mockedGetEnkryptBenchmarks).not.toHaveBeenCalled();
    });

    it('drops personal custom routers in an organization scope', async () => {
      mockedGetEnhancedOpenRouterModels.mockClear();
      mockedGetEnhancedOpenRouterModels.mockResolvedValue({
        data: [makeOpenRouterModel('anthropic/claude-3.5-sonnet')],
      } satisfies OpenRouterModelsResponse);
      const organization = await createTestOrganization(
        'Model Preferences Personal Router Org',
        testUser.id,
        0
      );
      const personalModelId = customRouterModelId('user', 'personal-router');
      const caller = await createCallerForRouter(testRouter, testUser.id);
      await caller.modelPreferences.addFavorite({ model: personalModelId });
      await caller.modelPreferences.addFavorite({ model: 'anthropic/claude-3.5-sonnet' });

      const result = await caller.modelPreferences.get({ organizationId: organization.id });

      expect(result.favorites).toEqual(['anthropic/claude-3.5-sonnet']);
    });

    it('keeps saved custom router models that the organization picker lists', async () => {
      mockedGetEnhancedOpenRouterModels.mockClear();
      mockedGetEnhancedOpenRouterModels.mockResolvedValue({
        data: [makeOpenRouterModel('anthropic/claude-3.5-sonnet')],
      } satisfies OpenRouterModelsResponse);
      const organization = await createTestOrganization(
        'Model Preferences Custom Router Org',
        testUser.id,
        0
      );
      const slug = 'team-router';
      await db.insert(auto_routing_custom_routers).values({
        owned_by_organization_id: organization.id,
        created_by_user_id: testUser.id,
        slug,
        name: 'Team Router',
        base_router: 'efficient',
        mode: 'cost_per_accuracy',
        entries: [{ kind: 'gateway', model: 'anthropic/claude-3.5-sonnet' }],
        default_entry_key: 'gateway:anthropic/claude-3.5-sonnet',
      });
      const customModelId = customRouterModelId('org', slug);
      const caller = await createCallerForRouter(testRouter, testUser.id);
      await caller.modelPreferences.addFavorite({ model: customModelId });
      await caller.modelPreferences.addFavorite({ model: 'openai/gpt-4o' });

      const result = await caller.modelPreferences.get({ organizationId: organization.id });

      expect(result.favorites).toEqual([customModelId]);
    });

    it('admits a parent-organization owner without a direct membership row', async () => {
      mockedGetEnhancedOpenRouterModels.mockClear();
      mockedGetEnhancedOpenRouterModels.mockResolvedValue({
        data: [makeOpenRouterModel('anthropic/claude-3.5-sonnet')],
      } satisfies OpenRouterModelsResponse);
      const parent = await createTestOrganization('Model Preferences Parent Org', testUser.id, 0);
      const childOwner = await insertTestUser({
        google_user_email: 'model-preferences-child-owner@example.com',
      });
      const child = await createTestOrganization('Model Preferences Child Org', childOwner.id, 0);
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, child.id));

      const caller = await createCallerForRouter(testRouter, testUser.id);
      await caller.modelPreferences.addFavorite({ model: 'openai/gpt-4o' });
      await caller.modelPreferences.addFavorite({ model: 'anthropic/claude-3.5-sonnet' });

      const result = await caller.modelPreferences.get({ organizationId: child.id });

      expect(result.favorites).toEqual(['anthropic/claude-3.5-sonnet']);
    });

    it('drops auto-routing models hidden by the organization catalog', async () => {
      mockedGetEnhancedOpenRouterModels.mockClear();
      mockedGetEnhancedOpenRouterModels.mockResolvedValue({
        data: [
          makeOpenRouterModel('kilo-auto/free'),
          makeOpenRouterModel('anthropic/claude-3.5-sonnet'),
        ],
      } satisfies OpenRouterModelsResponse);
      const organization = await createTestOrganization(
        'Model Preferences Auto Org',
        testUser.id,
        0
      );

      const caller = await createCallerForRouter(testRouter, testUser.id);
      await caller.modelPreferences.addFavorite({ model: 'kilo-auto/free' });
      await caller.modelPreferences.addFavorite({ model: 'anthropic/claude-3.5-sonnet' });

      const result = await caller.modelPreferences.get({ organizationId: organization.id });

      expect(result.favorites).toEqual(['anthropic/claude-3.5-sonnet']);
    });

    it('forwards the caller country context to the organization catalog', async () => {
      mockedGetEnhancedOpenRouterModels.mockClear();
      mockedGetEnhancedOpenRouterModels.mockResolvedValue({
        data: [makeOpenRouterModel('anthropic/claude-3.5-sonnet')],
      } satisfies OpenRouterModelsResponse);
      const organization = await createTestOrganization(
        'Model Preferences Country Org',
        testUser.id,
        0
      );

      const caller = await createCallerForRouter(testRouter, testUser.id, {
        headers: { 'x-vercel-ip-country': 'de' },
      });
      await caller.modelPreferences.addFavorite({ model: 'openai/gpt-4o' });
      await caller.modelPreferences.addFavorite({ model: 'anthropic/claude-3.5-sonnet' });

      const result = await caller.modelPreferences.get({ organizationId: organization.id });

      expect(result.favorites).toEqual(['anthropic/claude-3.5-sonnet']);
      expect(mockedGetEnhancedOpenRouterModels).toHaveBeenCalledWith(
        expect.objectContaining({ countryCode: 'DE', includeEnkrypt: false })
      );
      expect(mockedGetEnkryptBenchmarks).not.toHaveBeenCalled();
    });

    it('reads auto-free candidates once when validating a saved free auto favorite', async () => {
      mockedGetEnhancedOpenRouterModels.mockClear();
      mockedGetEnhancedOpenRouterModels.mockResolvedValue({
        data: [
          makeOpenRouterModel('kilo-auto/free'),
          makeOpenRouterModel('anthropic/claude-3.5-sonnet'),
        ],
      } satisfies OpenRouterModelsResponse);
      mockedGetAutoFreeCandidates.mockClear();
      mockedGetAutoFreeCandidates.mockResolvedValueOnce(['anthropic/claude-3.5-sonnet']);
      mockedAddAutoRoutingModels.mockClear();
      const organization = await createTestOrganization(
        'Model Preferences Auto Once Org',
        testUser.id,
        0
      );
      const caller = await createCallerForRouter(testRouter, testUser.id);
      await caller.modelPreferences.addFavorite({ model: 'kilo-auto/free' });

      await caller.modelPreferences.get({ organizationId: organization.id });

      expect(mockedGetAutoFreeCandidates).toHaveBeenCalledTimes(1);
      expect(mockedAddAutoRoutingModels).toHaveBeenCalledWith(expect.any(Array), undefined, [
        'anthropic/claude-3.5-sonnet',
      ]);
    });

    it('keeps a saved org router after many saved router slugs', async () => {
      mockedGetEnhancedOpenRouterModels.mockClear();
      mockedGetEnhancedOpenRouterModels.mockResolvedValue({
        data: [makeOpenRouterModel('anthropic/claude-3.5-sonnet')],
      } satisfies OpenRouterModelsResponse);
      const organization = await createTestOrganization(
        'Model Preferences Many Routers Org',
        testUser.id,
        0
      );
      const slug = 'bounded-router';
      await db.insert(auto_routing_custom_routers).values({
        owned_by_organization_id: organization.id,
        created_by_user_id: testUser.id,
        slug,
        name: 'Bounded Router',
        base_router: 'efficient',
        mode: 'cost_per_accuracy',
        entries: [{ kind: 'gateway', model: 'anthropic/claude-3.5-sonnet' }],
        default_entry_key: 'gateway:anthropic/claude-3.5-sonnet',
      });
      const customModelId = customRouterModelId('org', slug);
      const missingSlugs = Array.from({ length: MAX_CUSTOM_ROUTERS_PER_OWNER * 4 }, (_, index) =>
        customRouterModelId('org', `missing-${index}`)
      );
      await db.insert(user_model_preferences).values({
        user_id: testUser.id,
        favorites: [...missingSlugs, customModelId],
      });

      const caller = await createCallerForRouter(testRouter, testUser.id);
      const result = await caller.modelPreferences.get({ organizationId: organization.id });

      expect(result.favorites).toEqual([customModelId]);
    });

    it('falls back to the full catalog when auto-free candidates cannot be read', async () => {
      mockedGetEnhancedOpenRouterModels.mockClear();
      mockedGetEnhancedOpenRouterModels.mockResolvedValue({
        data: [
          makeOpenRouterModel('kilo-auto/free'),
          makeOpenRouterModel('anthropic/claude-3.5-sonnet'),
        ],
      } satisfies OpenRouterModelsResponse);
      mockedGetAutoFreeCandidates.mockRejectedValueOnce(new Error('unavailable'));
      const organization = await createTestOrganization(
        'Model Preferences Auto Fallback Org',
        testUser.id,
        0
      );
      const caller = await createCallerForRouter(testRouter, testUser.id);
      await caller.modelPreferences.addFavorite({ model: 'kilo-auto/free' });
      await caller.modelPreferences.addFavorite({ model: 'anthropic/claude-3.5-sonnet' });

      const result = await caller.modelPreferences.get({ organizationId: organization.id });

      expect(result.favorites).toEqual(['anthropic/claude-3.5-sonnet']);
      expect(mockedGetEnhancedOpenRouterModels).toHaveBeenCalledWith(
        expect.objectContaining({ includeEnkrypt: false })
      );
      expect(mockedGetEnkryptBenchmarks).not.toHaveBeenCalled();
    });
  });

  describe('cascade on user delete', () => {
    it('removes the row when the user is hard-deleted', async () => {
      const caller = await createCallerForRouter(testRouter, testUser.id);
      await caller.modelPreferences.addFavorite({ model: 'openai/gpt-4o' });

      const before = await db.query.user_model_preferences.findFirst({
        where: eq(user_model_preferences.user_id, testUser.id),
      });
      expect(before).toBeDefined();

      await db.delete(kilocode_users).where(eq(kilocode_users.id, testUser.id));

      const after = await db.query.user_model_preferences.findFirst({
        where: eq(user_model_preferences.user_id, testUser.id),
      });
      expect(after).toBeUndefined();
    });
  });
});
