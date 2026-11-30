import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { eq } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { modelsByProvider, organizations } from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { initializeMissingModelAllowLists } from '@/lib/organizations/model-allow-list';
import type {
  NormalizedOpenRouterResponse,
  NormalizedProvider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';

function buildSnapshot(
  providers: Array<{ slug: string; models: string[] }>
): NormalizedOpenRouterResponse {
  const mapped: NormalizedProvider[] = providers.map(({ slug, models }) => ({
    name: slug,
    displayName: slug,
    slug,
    dataPolicy: { training: false, retainsPrompts: false, canPublish: false },
    models: models.map(modelSlug => ({
      slug: modelSlug,
      name: modelSlug,
      author: slug,
      description: '',
      context_length: 0,
      input_modalities: [],
      output_modalities: [],
      group: 'other',
      updated_at: '',
      endpoint: {
        provider_display_name: slug,
        is_free: false,
        pricing: { prompt: '0', completion: '0' },
      },
    })),
  }));
  return {
    providers: mapped,
    total_providers: mapped.length,
    total_models: mapped.reduce((sum, p) => sum + p.models.length, 0),
    generated_at: '2026-01-01T00:00:00Z',
  };
}

async function settingsOf(organizationId: string) {
  const [row] = await db
    .select({ settings: organizations.settings })
    .from(organizations)
    .where(eq(organizations.id, organizationId));
  return row.settings;
}

describe('initializeMissingModelAllowLists', () => {
  const snapshot = buildSnapshot([
    { slug: 'openai', models: ['openai/gpt-4o', 'openai/gpt-4.1'] },
    { slug: 'z-ai', models: ['z-ai/glm-5'] },
  ]);

  async function storeSnapshot() {
    const [row] = await db
      .insert(modelsByProvider)
      .values({ data: snapshot })
      .returning({ id: modelsByProvider.id });
    return row.id;
  }

  beforeEach(async () => {
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(modelsByProvider);
  });

  afterEach(async () => {
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organizations);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(modelsByProvider);
  });

  test('initializes enterprise orgs without a list from the catalog and their deny list, once', async () => {
    const snapshotId = await storeSnapshot();
    const owner = await insertTestUser();
    const unrestricted = await createTestOrganization('Init Unrestricted', owner.id, 0);
    const restricted = await createTestOrganization('Init Restricted', owner.id, 0, {
      provider_allow_list: ['openai'],
      model_deny_list: ['openai/gpt-4o:free', 'gone/model'],
      disable_new_models: true,
    });
    const initialized = await createTestOrganization('Init Existing', owner.id, 0, {
      model_allow_list: ['openai/gpt-4o'],
    });
    const teams = await createTestOrganization('Init Teams', owner.id, 0, {}, true);
    const deleted = await createTestOrganization('Init Deleted', owner.id, 0);
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, deleted.id));

    expect(await initializeMissingModelAllowLists(snapshot, snapshotId)).toEqual({
      initializedCount: 2,
    });

    expect((await settingsOf(unrestricted.id)).model_allow_list).toEqual([
      'openai/gpt-4.1',
      'openai/gpt-4o',
      'z-ai/glm-5',
    ]);
    expect(await settingsOf(restricted.id)).toEqual({
      provider_allow_list: ['openai'],
      model_deny_list: ['openai/gpt-4o:free', 'gone/model'],
      disable_new_models: true,
      model_allow_list: ['openai/gpt-4.1', 'z-ai/glm-5'],
    });
    expect((await settingsOf(initialized.id)).model_allow_list).toEqual(['openai/gpt-4o']);
    expect((await settingsOf(teams.id)).model_allow_list).toBeUndefined();
    expect((await settingsOf(deleted.id)).model_allow_list).toBeUndefined();

    expect(await initializeMissingModelAllowLists(snapshot, snapshotId)).toEqual({
      initializedCount: 0,
    });
  });

  test('leaves orgs to a newer sync when its snapshot was superseded', async () => {
    const olderSnapshotId = await storeSnapshot();
    await storeSnapshot();
    const owner = await insertTestUser();
    const org = await createTestOrganization('Init Superseded', owner.id, 0);

    expect(await initializeMissingModelAllowLists(snapshot, olderSnapshotId)).toEqual({
      initializedCount: 0,
    });
    expect((await settingsOf(org.id)).model_allow_list).toBeUndefined();
  });

  test('reports an org it cannot update and carries on with the rest', async () => {
    const snapshotId = await storeSnapshot();
    const owner = await insertTestUser();
    const broken = await createTestOrganization('Init Broken', owner.id, 0, {
      data_collection: 'not-a-valid-value',
    });
    const healthy = await createTestOrganization('Init Healthy', owner.id, 0);

    expect(await initializeMissingModelAllowLists(snapshot, snapshotId)).toEqual({
      initializedCount: 1,
    });
    expect((await settingsOf(broken.id)).model_allow_list).toBeUndefined();
    expect((await settingsOf(healthy.id)).model_allow_list).toEqual([
      'openai/gpt-4.1',
      'openai/gpt-4o',
      'z-ai/glm-5',
    ]);
  });
});
