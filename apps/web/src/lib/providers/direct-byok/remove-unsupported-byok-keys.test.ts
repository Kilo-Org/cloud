import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { eq } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { byok_api_keys, organizations } from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { removeUnsupportedByokKeys } from './remove-unsupported-byok-keys';

describe('removeUnsupportedByokKeys', () => {
  let userId: string;

  beforeEach(async () => {
    userId = (await insertTestUser()).id;
  });

  afterEach(async () => {
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(byok_api_keys);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organizations);
  });

  async function remainingProviderIds(owner: { kilo_user_id: string } | { org_id: string }) {
    const rows = await db
      .select({ provider_id: byok_api_keys.provider_id })
      .from(byok_api_keys)
      .where(
        'kilo_user_id' in owner
          ? eq(byok_api_keys.kilo_user_id, owner.kilo_user_id)
          : eq(byok_api_keys.organization_id, owner.org_id)
      );
    return rows.map(row => row.provider_id).sort();
  }

  test('deletes user-managed keys of removed providers and keeps supported, private, coding plan, and recent keys', async () => {
    const organization = await createTestOrganization('Org', userId, 0);
    const created_at = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    await db.insert(byok_api_keys).values(
      [
        { kilo_user_id: userId, provider_id: 'anthropic' },
        { kilo_user_id: userId, provider_id: 'zai-coding' },
        { kilo_user_id: userId, provider_id: 'codestral' },
        { kilo_user_id: userId, provider_id: 'openrouter' },
        { kilo_user_id: userId, provider_id: 'removed-provider' },
        {
          kilo_user_id: userId,
          provider_id: 'removed-plan-provider',
          management_source: 'coding_plan' as const,
        },
        { organization_id: organization.id, provider_id: 'private-a1b2c3d4e5' },
        { organization_id: organization.id, provider_id: 'vercel-ai-gateway' },
        { organization_id: organization.id, provider_id: 'removed-provider' },
      ].map(row => ({ ...row, created_at, created_by: userId }))
    );
    await db.insert(byok_api_keys).values({
      kilo_user_id: userId,
      provider_id: 'recent-removed-provider',
      created_by: userId,
    });

    await expect(removeUnsupportedByokKeys()).resolves.toEqual([
      'removed-provider',
      'removed-provider',
    ]);

    expect(await remainingProviderIds({ kilo_user_id: userId })).toEqual([
      'anthropic',
      'codestral',
      'openrouter',
      'recent-removed-provider',
      'removed-plan-provider',
      'zai-coding',
    ]);
    expect(await remainingProviderIds({ org_id: organization.id })).toEqual([
      'private-a1b2c3d4e5',
      'vercel-ai-gateway',
    ]);
    await expect(removeUnsupportedByokKeys()).resolves.toEqual([]);
  });
});
