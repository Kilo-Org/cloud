import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { eq } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { organizations } from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { stripObsoleteOrganizationSettings } from '@/lib/organizations/obsolete-settings-cleanup';

async function settingsOf(organizationId: string) {
  const [row] = await db
    .select({ settings: organizations.settings })
    .from(organizations)
    .where(eq(organizations.id, organizationId));
  return row.settings;
}

describe('stripObsoleteOrganizationSettings', () => {
  let ownerId: string;

  beforeEach(async () => {
    ownerId = (await insertTestUser()).id;
  });

  afterEach(async () => {
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organizations);
  });

  test('removes the obsolete keys and keeps every other setting', async () => {
    const withBoth = await createTestOrganization('Both keys', ownerId, 0, {
      provider_allow_list: ['openai'],
      provider_deny_list: ['legacy-provider'],
      provider_policy_mode: 'allow',
      model_deny_list: ['openai/gpt-4o'],
    });
    const withOne = await createTestOrganization(
      'One key',
      ownerId,
      0,
      { provider_deny_list: [], default_model: 'openai/gpt-4.1' },
      true
    );
    const untouched = await createTestOrganization('Untouched', ownerId, 0, {
      provider_allow_list: ['anthropic'],
    });

    await expect(stripObsoleteOrganizationSettings()).resolves.toBe(2);

    expect(await settingsOf(withBoth.id)).toEqual({
      provider_allow_list: ['openai'],
      model_deny_list: ['openai/gpt-4o'],
    });
    expect(await settingsOf(withOne.id)).toEqual({ default_model: 'openai/gpt-4.1' });
    expect(await settingsOf(untouched.id)).toEqual({ provider_allow_list: ['anthropic'] });
    await expect(stripObsoleteOrganizationSettings()).resolves.toBe(0);
  });

  test('works through the organizations a batch at a time', async () => {
    for (let index = 0; index < 3; index++) {
      await createTestOrganization(`Org ${index}`, ownerId, 0, { provider_policy_mode: 'allow' });
    }

    await expect(stripObsoleteOrganizationSettings(2)).resolves.toBe(2);
    await expect(stripObsoleteOrganizationSettings(2)).resolves.toBe(1);
    await expect(stripObsoleteOrganizationSettings(2)).resolves.toBe(0);
  });
});
