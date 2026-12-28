import { expect, test, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { createDrizzleClient } from '@kilocode/db/client';
import {
  modelsByProvider,
  organization_audit_logs,
  organization_memberships,
  organizations,
} from '@kilocode/db/schema';
import type { StoredModelsByProvider, OrganizationSettings } from '@kilocode/db/schema-types';
import { eq } from 'drizzle-orm';
import { z } from 'zod';

const providerAlpha = 'e2e-alpha';
const providerBeta = 'e2e-beta';
const modelA = 'e2e/model-a';
const modelB = 'e2e/model-b';
const modelC = 'e2e/model-c';

function buildSnapshot(
  providers: Array<{ slug: string; models: string[] }>
): StoredModelsByProvider {
  const mapped = providers.map(({ slug, models }) => ({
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
    total_models: mapped.reduce((sum, provider) => sum + provider.models.length, 0),
    generated_at: '2026-01-01T00:00:00Z',
  };
}

const snapshot = buildSnapshot([
  { slug: providerAlpha, models: [modelA, modelB] },
  { slug: providerBeta, models: [modelC] },
]);

const baseSettings = {
  provider_allow_list: [providerAlpha, providerBeta],
  model_allow_list: [modelA],
  model_deny_list: [modelB],
} satisfies OrganizationSettings;

let database: ReturnType<typeof createDrizzleClient> | undefined;
let snapshotId: number | undefined;

function getDb() {
  if (!database) throw new Error('The database client is created in beforeAll');
  return database.db;
}

async function withOrganization(
  page: Page,
  settings: OrganizationSettings,
  run: (organizationId: string) => Promise<void>
) {
  const response = await page.request.get('/api/auth/session');
  const { kiloUserId } = z.object({ kiloUserId: z.string() }).parse(await response.json());
  const organizationId = randomUUID();
  try {
    await getDb().insert(organizations).values({
      id: organizationId,
      name: 'Model allow list e2e organization',
      created_by_kilo_user_id: kiloUserId,
      plan: 'enterprise',
      settings,
    });
    await getDb().insert(organization_memberships).values({
      organization_id: organizationId,
      kilo_user_id: kiloUserId,
      role: 'owner',
    });
    await run(organizationId);
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await getDb()
      .delete(organization_audit_logs)
      .where(eq(organization_audit_logs.organization_id, organizationId));
    await getDb()
      .delete(organization_memberships)
      .where(eq(organization_memberships.organization_id, organizationId));
    await getDb().delete(organizations).where(eq(organizations.id, organizationId));
  }
}

async function readSettings(organizationId: string): Promise<OrganizationSettings> {
  const [row] = await getDb()
    .select({ settings: organizations.settings })
    .from(organizations)
    .where(eq(organizations.id, organizationId));
  if (!row) throw new Error(`Organization ${organizationId} not found`);
  return row.settings;
}

/** Serves the catalog the page reads from the ai-gateway, which does not run locally. */
async function mockCatalog(page: Page) {
  await page.route('**/api/openrouter/models-by-provider', route =>
    route.fulfill({ json: snapshot })
  );
}

async function openProvidersAndModels(page: Page, organizationId: string) {
  await mockCatalog(page);
  await page.goto(`/organizations/${organizationId}/providers-and-models`);
  await expect(page.getByText(modelA, { exact: true }).first()).toBeVisible({ timeout: 30_000 });
}

const modelCheckbox = (page: Page, modelId: string) =>
  page
    .getByRole('tabpanel', { name: 'Models' })
    .locator('label')
    .filter({ has: page.getByText(modelId, { exact: true }) })
    .getByRole('checkbox');

const providerCheckbox = (page: Page, providerSlug: string) =>
  page
    .getByRole('tabpanel', { name: 'Providers' })
    .locator('label')
    .filter({ has: page.getByText(providerSlug, { exact: true }) })
    .getByRole('checkbox');

const batchedInputSchema = z.object({ '0': z.record(z.string(), z.unknown()) });

/** Saves the form and returns the `updateAllowLists` input it sent. */
async function saveAndCaptureInput(page: Page): Promise<Record<string, unknown>> {
  const requestPromise = page.waitForRequest(
    request =>
      request.method() === 'POST' &&
      request.url().includes('organizations.settings.updateAllowLists')
  );
  const responsePromise = page.waitForResponse(response =>
    response.url().includes('organizations.settings.updateAllowLists')
  );
  await page.getByRole('button', { name: 'Save Changes' }).click();
  const request = await requestPromise;
  expect((await responsePromise).ok()).toBe(true);
  await expect(page.getByText('Model and provider access saved')).toBeVisible();
  return batchedInputSchema.parse(request.postDataJSON())['0'];
}

test.describe('organization model allow list', () => {
  test.describe.configure({ mode: 'default' });

  test.beforeAll(async () => {
    const connectionString = process.env.POSTGRES_URL;
    if (!connectionString) throw new Error('POSTGRES_URL is required for this spec');
    database = createDrizzleClient({ connectionString, poolConfig: { max: 2 } });
    // The server reads the catalog from the latest snapshot row, so it goes in before any request.
    const [row] = await getDb()
      .insert(modelsByProvider)
      .values({ data: snapshot })
      .returning({ id: modelsByProvider.id });
    snapshotId = row.id;
  });

  test.afterAll(async () => {
    try {
      if (snapshotId !== undefined) {
        await getDb().delete(modelsByProvider).where(eq(modelsByProvider.id, snapshotId));
      }
    } finally {
      await database?.pool.end();
    }
  });

  test('a form save applies only the changed model and denies unseen models under disable_new_models', async ({
    page,
  }) => {
    await withOrganization(page, { ...baseSettings, disable_new_models: true }, async id => {
      await openProvidersAndModels(page, id);
      await expect(modelCheckbox(page, modelA)).toBeChecked();
      await expect(modelCheckbox(page, modelB)).not.toBeChecked();
      // C is on neither list. The form agrees with enforcement before the next sync.
      await expect(modelCheckbox(page, modelC)).not.toBeChecked();
      await expect(page.getByRole('button', { name: 'Keep disabled' })).toHaveCount(0);

      await modelCheckbox(page, modelB).click();
      await expect(modelCheckbox(page, modelB)).toBeChecked();
      const input = await saveAndCaptureInput(page);
      expect(input).toEqual({
        organizationId: id,
        model_changes: { enable: [modelB], disable: [] },
      });

      const settings = await readSettings(id);
      expect(settings.model_allow_list).toEqual([modelA, modelB]);
      expect(settings).not.toHaveProperty('model_deny_list');
      expect(settings.provider_allow_list).toEqual([providerAlpha, providerBeta]);

      await page.reload();
      await expect(modelCheckbox(page, modelB)).toBeChecked();
      await expect(modelCheckbox(page, modelC)).not.toBeChecked();
    });
  });

  test('resuming automatic admission keeps previously blocked models off without a reload', async ({
    page,
  }) => {
    await withOrganization(
      page,
      { disable_new_models: true, model_allow_list: [modelA] },
      async id => {
        await openProvidersAndModels(page, id);
        await page.getByRole('tab', { name: 'Advanced policies' }).click();
        const toggle = page.getByRole('switch', { name: 'Enable new models by default' });
        await toggle.click();
        await expect(toggle).toBeChecked();
        await expect(page.getByText('Advanced policies saved')).toBeVisible();
        expect((await readSettings(id)).model_deny_list).toEqual([modelB, modelC]);
        await page.getByRole('tab', { name: 'Models', exact: true }).click();
        await expect(modelCheckbox(page, modelA)).toBeChecked();
        await expect(modelCheckbox(page, modelB)).not.toBeChecked();
        await expect(page.getByRole('button', { name: 'Keep disabled' })).toHaveCount(0);
      }
    );
  });

  test('a provider-only save sends no model fields and leaves the model lists alone', async ({
    page,
  }) => {
    await withOrganization(page, { ...baseSettings, disable_new_models: true }, async id => {
      await openProvidersAndModels(page, id);
      await page.getByRole('tab', { name: 'Providers' }).click();
      await expect(providerCheckbox(page, providerBeta)).toBeChecked();
      await providerCheckbox(page, providerBeta).click();
      await expect(providerCheckbox(page, providerBeta)).not.toBeChecked();

      const input = await saveAndCaptureInput(page);
      expect(input).toEqual({ organizationId: id, provider_allow_list: [providerAlpha] });

      const settings = await readSettings(id);
      expect(settings.provider_allow_list).toEqual([providerAlpha]);
      expect(settings.model_allow_list).toEqual([modelA]);
      expect(settings.model_deny_list).toEqual([modelB]);
    });
  });

  test('a missing allow list uses the recovered catalog after an empty response', async ({
    page,
  }) => {
    await withOrganization(page, { model_deny_list: [modelB] }, async id => {
      await mockCatalog(page);
      await page.route(
        '**/api/openrouter/models-by-provider',
        route => route.fulfill({ json: buildSnapshot([]) }),
        { times: 1 }
      );
      await page.goto(`/organizations/${id}/providers-and-models`);
      await page.getByRole('button', { name: 'Retry', exact: true }).click();
      await expect(modelCheckbox(page, modelA)).toBeChecked();
      await expect(modelCheckbox(page, modelB)).not.toBeChecked();
      await expect(modelCheckbox(page, modelC)).toBeChecked();
      await expect(page.getByRole('button', { name: 'Save Changes' })).toHaveCount(0);
    });
  });

  test('saving disables edits without displaying a permission warning', async ({ page }) => {
    await withOrganization(page, baseSettings, async id => {
      await openProvidersAndModels(page, id);
      const release = Promise.withResolvers<void>();
      await page.route('**/*organizations.settings.updateAllowLists*', async route => {
        await release.promise;
        await route.continue();
      });
      await modelCheckbox(page, modelB).click();
      const save = page.getByRole('button', { name: 'Save Changes' });
      await save.click();
      try {
        await expect(save).toBeDisabled();
        await expect(modelCheckbox(page, modelB)).toBeDisabled();
        await expect(
          page.getByText('Only organization owners and admins can change model access.')
        ).toHaveCount(0);
        await page.getByRole('tab', { name: 'Providers' }).click();
        await expect(providerCheckbox(page, providerAlpha)).toBeDisabled();
        await expect(
          page.getByText('Only organization owners and admins can change provider access.')
        ).toHaveCount(0);
      } finally {
        release.resolve();
      }
      await expect(save).toHaveCount(0);
    });
  });

  test('a stale form preserves a concurrent edit and adopts the saved allow list', async ({
    page,
  }) => {
    await withOrganization(page, { ...baseSettings, disable_new_models: true }, async id => {
      await openProvidersAndModels(page, id);
      await modelCheckbox(page, modelA).click();
      await getDb()
        .update(organizations)
        .set({
          settings: {
            ...baseSettings,
            disable_new_models: true,
            model_allow_list: [modelA, modelC],
            provider_allow_list: [providerBeta],
          },
        })
        .where(eq(organizations.id, id));

      expect(await saveAndCaptureInput(page)).toEqual({
        organizationId: id,
        model_changes: { enable: [], disable: [modelA] },
      });
      expect(await readSettings(id)).toMatchObject({
        model_allow_list: [modelC],
        provider_allow_list: [providerBeta],
      });
      await expect(modelCheckbox(page, modelC)).toBeChecked();
    });
  });

  test('Disable all shown keeps a pending model off when new models are enabled by default', async ({
    page,
  }) => {
    await withOrganization(page, baseSettings, async id => {
      await openProvidersAndModels(page, id);
      await expect(modelCheckbox(page, modelC)).not.toBeChecked();
      await page.getByRole('button', { name: /^Disable all shown/ }).click();
      const input = await saveAndCaptureInput(page);
      expect(input.model_changes).toEqual({ enable: [], disable: [modelA, modelC] });
      const settings = await readSettings(id);
      expect(settings.model_allow_list).toEqual([]);
      expect(settings.model_deny_list?.toSorted()).toEqual([modelA, modelB, modelC]);
      await expect(modelCheckbox(page, modelC)).not.toBeChecked();
    });
  });

  test('an admin can keep a pending model disabled without changing any checked models', async ({
    page,
  }) => {
    await withOrganization(page, baseSettings, async id => {
      await openProvidersAndModels(page, id);
      const keepDisabled = page.getByRole('button', { name: 'Keep disabled' });
      await keepDisabled.click();
      await expect(modelCheckbox(page, modelC)).not.toBeChecked();
      await page.getByRole('button', { name: 'Discard changes' }).click();
      await keepDisabled.click();
      const input = await saveAndCaptureInput(page);
      expect(input.model_changes).toEqual({ enable: [], disable: [modelC] });
      const settings = await readSettings(id);
      expect(settings).not.toHaveProperty('model_allow_list');
      expect(settings.model_deny_list?.toSorted()).toEqual([modelB, modelC]);
      await expect(modelCheckbox(page, modelA)).toBeChecked();
      await expect(modelCheckbox(page, modelC)).not.toBeChecked();
      await expect(keepDisabled).toHaveCount(0);
    });
  });

  test('the provider dialog identifies a pending model and allows keeping it off', async ({
    page,
  }) => {
    await withOrganization(page, baseSettings, async id => {
      await openProvidersAndModels(page, id);
      await page.getByRole('tab', { name: 'Providers' }).click();
      await page
        .locator('label')
        .filter({ has: page.getByText(providerBeta, { exact: true }) })
        .getByRole('button', { name: 'View provider details' })
        .click();
      const dialog = page.getByRole('dialog');
      await expect(
        dialog.getByText('Will be enabled automatically, or when you next save model changes.')
      ).toBeVisible();
      await dialog.getByRole('button', { name: 'Keep disabled' }).click();
      await page.keyboard.press('Escape');
      expect((await saveAndCaptureInput(page)).model_changes).toEqual({
        enable: [],
        disable: [modelC],
      });
    });
  });

  test('enabling the last disabled model restores unrestricted catalog access', async ({
    page,
  }) => {
    await withOrganization(page, baseSettings, async id => {
      await openProvidersAndModels(page, id);
      await expect(modelCheckbox(page, modelC)).not.toBeChecked();
      await modelCheckbox(page, modelB).click();
      await saveAndCaptureInput(page);
      await expect(modelCheckbox(page, modelC)).toBeChecked();

      const settings = await readSettings(id);
      expect(settings).not.toHaveProperty('model_allow_list');
      expect(settings.model_deny_list).toEqual([]);
    });
  });

  test('the defaults endpoint enforces the allow list, not the deny list', async ({ page }) => {
    const settings = {
      ...baseSettings,
      model_allow_list: [modelA, modelB],
      model_deny_list: [],
      disable_new_models: true,
    } satisfies OrganizationSettings;
    const readDefaultModel = async (id: string) => {
      const response = await page.request.get(`/api/organizations/${id}/defaults`);
      expect(response.status()).toBe(200);
      return z.object({ defaultModel: z.string() }).parse(await response.json()).defaultModel;
    };

    // C is on neither list, so it is denied and the first allowed snapshot model is used.
    await withOrganization(page, { ...settings, default_model: modelC }, async id => {
      expect(await readDefaultModel(id)).toBe(modelA);
    });
    await withOrganization(page, { ...settings, default_model: modelB }, async id => {
      expect(await readDefaultModel(id)).toBe(modelB);
    });
    await withOrganization(page, { ...settings, default_model: modelA }, async id => {
      expect(await readDefaultModel(id)).toBe(modelA);
    });
  });
});
