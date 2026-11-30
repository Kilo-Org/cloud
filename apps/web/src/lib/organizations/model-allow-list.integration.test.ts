import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { eq } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { modelsByProvider, organizations } from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { backfillModelAllowLists } from '@/lib/organizations/model-allow-list';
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

describe('backfillModelAllowLists', () => {
  const snapshot = buildSnapshot([
    { slug: 'openai', models: ['openai/gpt-4o', 'openai/gpt-4.1'] },
    { slug: 'z-ai', models: ['z-ai/glm-5'] },
  ]);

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

  test('initializes every enterprise org from the snapshot and its deny list, idempotently', async () => {
    await db.insert(modelsByProvider).values({ data: snapshot });
    const owner = await insertTestUser();
    const unrestricted = await createTestOrganization('Backfill Unrestricted', owner.id, 0);
    const restricted = await createTestOrganization('Backfill Restricted', owner.id, 0, {
      provider_allow_list: ['openai'],
      model_deny_list: ['openai/gpt-4o:free', 'gone/model'],
      disable_new_models: true,
    });
    const stale = await createTestOrganization('Backfill Stale', owner.id, 0, {
      model_allow_list: ['gone/model', 'openai/gpt-4o'],
    });
    const teams = await createTestOrganization('Backfill Teams', owner.id, 0, {}, true);
    const deleted = await createTestOrganization('Backfill Deleted', owner.id, 0);
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, deleted.id));

    const first = await backfillModelAllowLists({ execute: true });

    expect(first).toEqual({
      snapshotId: expect.any(Number),
      scannedCount: 3,
      changedCount: 3,
      failedCount: 0,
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
    expect((await settingsOf(stale.id)).model_allow_list).toEqual([
      'openai/gpt-4.1',
      'openai/gpt-4o',
      'z-ai/glm-5',
    ]);
    expect((await settingsOf(teams.id)).model_allow_list).toBeUndefined();
    expect((await settingsOf(deleted.id)).model_allow_list).toBeUndefined();

    const second = await backfillModelAllowLists({ execute: true });
    expect(second).toEqual({
      snapshotId: first.snapshotId,
      scannedCount: 3,
      changedCount: 0,
      failedCount: 0,
    });
  });

  test('only counts the changes in a dry run', async () => {
    await db.insert(modelsByProvider).values({ data: snapshot });
    const owner = await insertTestUser();
    const org = await createTestOrganization('Backfill Dry Run', owner.id, 0);

    const result = await backfillModelAllowLists({ execute: false });

    expect(result.changedCount).toBe(1);
    expect((await settingsOf(org.id)).model_allow_list).toBeUndefined();
  });

  test('reports an org it cannot update and carries on with the rest', async () => {
    await db.insert(modelsByProvider).values({ data: snapshot });
    const owner = await insertTestUser();
    const broken = await createTestOrganization('Backfill Broken', owner.id, 0, {
      data_collection: 'not-a-valid-value',
    });
    const healthy = await createTestOrganization('Backfill Healthy', owner.id, 0);
    const failures: string[] = [];

    const result = await backfillModelAllowLists({
      execute: true,
      onProgress: (organizationId, outcome) => {
        if (outcome === 'failed') failures.push(organizationId);
      },
    });

    expect(result).toMatchObject({ scannedCount: 2, changedCount: 1, failedCount: 1 });
    expect(failures).toEqual([broken.id]);
    expect((await settingsOf(broken.id)).model_allow_list).toBeUndefined();
    expect((await settingsOf(healthy.id)).model_allow_list).toEqual([
      'openai/gpt-4.1',
      'openai/gpt-4o',
      'z-ai/glm-5',
    ]);
  });

  test('changes nothing without a snapshot', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('Backfill No Snapshot', owner.id, 0);

    const result = await backfillModelAllowLists({ execute: true });

    expect(result).toEqual({ snapshotId: null, scannedCount: 0, changedCount: 0, failedCount: 0 });
    expect((await settingsOf(org.id)).model_allow_list).toBeUndefined();
  });
});
