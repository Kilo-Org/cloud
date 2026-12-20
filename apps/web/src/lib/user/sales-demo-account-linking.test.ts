import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { kilocode_users, transactional_email_log, user_auth_provider } from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createOrUpdateUser } from './index';

describe('createOrUpdateUser email auto-linking safeguards', () => {
  const createdUserIds: string[] = [];

  afterEach(async () => {
    if (createdUserIds.length === 0) return;
    await db
      .delete(user_auth_provider)
      .where(inArray(user_auth_provider.kilo_user_id, createdUserIds));
    await db
      .delete(transactional_email_log)
      .where(inArray(transactional_email_log.user_id, createdUserIds));
    await db.delete(kilocode_users).where(inArray(kilocode_users.id, createdUserIds));
    createdUserIds.length = 0;
  });

  it('refuses email auto-linking into a synthetic sales-demo member', async () => {
    const suffix = randomUUID();
    const email = `sales-demo-link-${suffix}@harborline.ai`;
    const existing = await insertTestUser({
      id: `sales-demo-member-test-${suffix}`,
      google_user_email: email,
      normalized_email: email,
      google_user_name: 'Ava Chen',
      google_user_image_url: 'https://example.com/existing.png',
      hosted_domain: null,
    });
    createdUserIds.push(existing.id);

    const result = await createOrUpdateUser(
      {
        google_user_email: email,
        google_user_name: 'Attacker Name',
        google_user_image_url: 'https://example.com/attacker.png',
        hosted_domain: 'example.com',
        provider: 'github',
        provider_account_id: `github-${suffix}`,
        display_name: 'attacker',
      },
      undefined,
      true
    );

    expect(result).toEqual({ success: false, error: 'BLOCKED' });

    const providers = await db
      .select({ provider_account_id: user_auth_provider.provider_account_id })
      .from(user_auth_provider)
      .where(eq(user_auth_provider.kilo_user_id, existing.id));
    expect(providers).toHaveLength(0);

    const [persisted] = await db
      .select()
      .from(kilocode_users)
      .where(eq(kilocode_users.id, existing.id))
      .limit(1);
    expect(persisted?.google_user_name).toBe('Ava Chen');
    expect(persisted?.google_user_image_url).toBe(existing.google_user_image_url);
    expect(persisted?.hosted_domain).toBeNull();
  });

  it('refuses email auto-linking into a blocked account', async () => {
    const suffix = randomUUID();
    const email = `blocked-autolink-${suffix}@example.com`;
    const existing = await insertTestUser({
      google_user_email: email,
      normalized_email: email,
      google_user_name: 'Blocked Person',
      google_user_image_url: 'https://example.com/existing.png',
      hosted_domain: null,
      blocked_reason: 'abuse',
    });
    createdUserIds.push(existing.id);

    const result = await createOrUpdateUser(
      {
        google_user_email: email,
        google_user_name: 'Attacker Name',
        google_user_image_url: 'https://example.com/attacker.png',
        hosted_domain: 'example.com',
        provider: 'github',
        provider_account_id: `github-${suffix}`,
        display_name: 'attacker',
      },
      undefined,
      true
    );

    expect(result).toEqual({ success: false, error: 'BLOCKED' });

    const providers = await db
      .select({ provider_account_id: user_auth_provider.provider_account_id })
      .from(user_auth_provider)
      .where(eq(user_auth_provider.kilo_user_id, existing.id));
    expect(providers).toHaveLength(0);

    const [persisted] = await db
      .select()
      .from(kilocode_users)
      .where(eq(kilocode_users.id, existing.id))
      .limit(1);
    expect(persisted?.google_user_name).toBe('Blocked Person');
    expect(persisted?.google_user_image_url).toBe(existing.google_user_image_url);
    expect(persisted?.hosted_domain).toBeNull();
  });
});
